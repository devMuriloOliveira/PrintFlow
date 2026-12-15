import { getTenantData } from '../data.js'
import { getTenantId } from '../config/tenant.js'
import { env } from '../config/env.js'
import { hasDatabase, withTenant } from '../db/pool.js'
import { readJsonBody } from '../http/body.js'
import { sendJson } from '../http/response.js'
import { listResource } from '../repositories/appDataRepository.js'
import { createFilamentMovementWithClient } from '../repositories/inventoryRepository.js'
import {
  consumeProductionMaterialReservation,
  ensureFulfillmentPrintJobMaterial,
  markProductionMaterialPending,
  releaseProductionMaterialReservation,
  reserveProductionMaterial
} from '../services/productionInventory.js'
import { createPendingProductionOutput } from '../services/productionOutput.js'
import { approveProductionOutput } from '../services/productionOutput.js'
import { productUnitsPerRun } from '../services/salesFulfillment.js'
import { getAuthUser } from './auth.js'
import { writeAuditEvent, writeOperationalNotification } from '../services/operationalEvents.js'
import { canAccessRequest } from '../auth/authorization.js'

const intOrNull = (value) => {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

const normalizeQuantity = (value) => {
  const parsed = Math.floor(Number(value ?? 1))
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1
}

const manualRunsForProduct = (product, requestedQuantity) => {
  const costBreakdown = product?.cost_breakdown ?? product?.costBreakdown
  if (Number(costBreakdown?.unitsPerRun ?? costBreakdown?.batchQuantity ?? 1) > 1000) {
    throw new Error('Rendimento acima de 1000 unidades por execucao nao suportado. Revise o cadastro do produto.')
  }
  const unitsPerRun = productUnitsPerRun({ cost_breakdown: costBreakdown })
  const runsRequired = Math.ceil(normalizeQuantity(requestedQuantity) / unitsPerRun)
  if (runsRequired > 100) throw new Error('Adicione no maximo 100 execucoes por vez na fila.')
  return { unitsPerRun, runsRequired }
}

const manualRunNotes = (notes, runIndex, runsRequired, unitsPerRun) => [
  String(notes || 'Adicionado manualmente pela tela de impressoras'),
  runsRequired > 1 ? `Execucao ${runIndex + 1}/${runsRequired}; ${unitsPerRun} unidade(s) fisicas por arquivo.` : ''
].filter(Boolean).join(' ')

const itemId = (item) => String(item?.dbId || item?.id || '')

const queuedSort = (a, b) => {
  const priority = Number(b.priority || 0) - Number(a.priority || 0)
  if (priority) return priority
  return String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
}

export const reorderQueueIds = (queue, printJobId, { direction = '', targetId = '' } = {}) => {
  const ordered = queue.map(String)
  const index = ordered.indexOf(String(printJobId))
  if (index < 0) return ordered
  let targetIndex = targetId ? ordered.indexOf(String(targetId)) : direction === 'up' ? index - 1 : index + 1
  if (targetIndex < 0 || targetIndex >= ordered.length || targetIndex === index) return ordered
  const [removed] = ordered.splice(index, 1)
  if (index < targetIndex) targetIndex -= 1
  ordered.splice(targetIndex, 0, removed)
  return ordered
}

const localId = () => String(Date.now() + Math.floor(Math.random() * 1000))

const localPrintJobs = async (req) =>
  getTenantData(await getTenantId(req)).printJobs

const sendPrintJobs = async (req, res, status = 200) => {
  const tenantId = await getTenantId(req)
  const list = hasDatabase
    ? await listResource(tenantId, 'printJobs')
    : getTenantData(tenantId).printJobs

  return sendJson(res, status, list)
}

const findLocalJob = (list, id) =>
  list.find((item) => itemId(item) === String(id))

const syncLocalOrderStatus = (tenantId, orderId, status) => {
  if (!orderId) return
  const order = getTenantData(tenantId).orders.find((item) => itemId(item) === String(orderId))
  const expectedCurrentStatus = status === 'Producao' ? 'Novo' : 'Producao'
  if (order && String(order.status || 'Novo') === expectedCurrentStatus) order.status = status
}

const materialUsageForJob = (product, quantity) => {
  const filamentId = String(product?.filament_id ?? product?.filamentId ?? '').trim() || null
  const pieceWeight = Number(product?.weight ?? product?.cost_breakdown?.materialWeight ?? product?.costBreakdown?.materialWeight ?? 0)
  const wastePercent = Math.max(0, Number(product?.cost_breakdown?.wastePercent ?? product?.costBreakdown?.wastePercent ?? 0))
  const grams = Math.round(pieceWeight * normalizeQuantity(quantity) * (1 + wastePercent / 100) * 100) / 100
  return { filamentId, grams }
}

const syncOrderStatusFromPrintJob = async (client, tenantId, orderId, nextStatus, printJobId) => {
  if (!orderId) return
  if (nextStatus === 'Impresso') {
    const job = await client.query(
      'select fulfillment_plan_id from print_jobs where tenant_id = $1 and id = $2 limit 1',
      [tenantId, printJobId]
    )
    if (job.rows[0]?.fulfillment_plan_id) {
      const pending = await client.query(
        `select 1 from print_jobs
          where tenant_id = $1 and fulfillment_plan_id = $2
            and status not in ('completed', 'cancelled')
            and not (
              status = 'failed' and exists (
                select 1 from print_jobs retry
                 where retry.tenant_id = print_jobs.tenant_id
                   and retry.retry_of_job_id = print_jobs.id
              )
            )
          limit 1`,
        [tenantId, job.rows[0].fulfillment_plan_id]
      )
      if (pending.rowCount) return
    }
  }
  const current = await client.query(
    'select id, status from orders where tenant_id = $1 and id = $2 for update',
    [tenantId, orderId]
  )
  if (!current.rowCount) return

  const fromStatus = String(current.rows[0].status || 'Novo')
  const expectedCurrentStatus = nextStatus === 'Producao' ? 'Novo' : 'Producao'
  if (fromStatus !== expectedCurrentStatus) return

  await client.query(
    'update orders set status = $3 where tenant_id = $1 and id = $2',
    [tenantId, orderId, nextStatus]
  )
  await writeAuditEvent(tenantId, {
    action: 'orders.stage_advanced', actorType: 'system',
    entityType: 'orders', entityId: String(orderId),
    details: { fromStatus, toStatus: nextStatus, source: 'print_job', printJobId: String(printJobId) }
  }, client)
}

export const handlePrintJobEnqueue = async (req, res) => {
  const body = await readJsonBody(req)
  const tenantId = await getTenantId(req)
  const productId = intOrNull(body?.productId)
  const printerId = intOrNull(body?.printerId)
  const agentPrinterId = intOrNull(body?.agentPrinterId)

  if (!productId) {
    return sendJson(res, 400, { error: 'Produto obrigatorio para adicionar na fila.' })
  }

  if (!printerId) {
    return sendJson(res, 400, { error: 'Impressora obrigatoria para adicionar na fila.' })
  }

  if (hasDatabase) {
    await withTenant(tenantId, async (client) => {
      const product = await client.query(
        'select id, name, cost_breakdown from products where tenant_id = $1 and id = $2 limit 1 for update',
        [tenantId, productId]
      )

      if (!product.rowCount) throw new Error('Registro nao encontrado')
      const { unitsPerRun, runsRequired } = manualRunsForProduct(product.rows[0], body?.quantity)

      const printer = await client.query(
        'select id, name, agent_printer_id from printers where tenant_id = $1 and id = $2 limit 1',
        [tenantId, printerId]
      )

      if (!printer.rowCount) throw new Error('Registro nao encontrado')

      if (agentPrinterId) {
        const agentPrinter = await client.query(
          `select id
             from agent_printers
            where tenant_id = $1
              and id = $2
              and printer_id is not distinct from $3::bigint
            limit 1`,
          [tenantId, agentPrinterId, printerId]
        )

        if (!agentPrinter.rowCount) throw new Error('Registro nao encontrado')
      }

      const priorityResult = await client.query(
        `select coalesce(max(priority), 0) + 1 as next_priority
           from print_jobs
          where tenant_id = $1
            and printer_id is not distinct from $2::bigint
            and status = 'queued'`,
        [tenantId, printerId]
      )

      for (let runIndex = 0; runIndex < runsRequired; runIndex += 1) {
        const inserted = await client.query(
          `insert into print_jobs (
             tenant_id,
             product_id,
             printer_id,
             agent_printer_id,
             source,
             title,
             quantity,
             priority,
             status,
             notes
           ) values (
             $1,
             $2,
             $3,
             $4,
             $5,
             $6,
             $7,
             $8,
             'queued',
             $9
           ) returning id`,
          [
            tenantId,
            productId,
            printerId,
            agentPrinterId,
            String(body?.source || 'manual'),
            String(body?.title || body?.productName || product.rows[0].name || ''),
            unitsPerRun,
            Number(priorityResult.rows[0]?.next_priority || 1) + runsRequired - runIndex - 1,
            manualRunNotes(body?.notes, runIndex, runsRequired, unitsPerRun)
          ]
        )
        const reservation = await reserveProductionMaterial({
          client,
          tenantId,
          printJobId: inserted.rows[0].id,
          productId,
          quantity: unitsPerRun
        })
        if (!reservation.reserved && reservation.reason === 'recipe_missing') {
          await writeOperationalNotification(tenantId, {
            type: 'inventory.production_recipe_missing', severity: 'warning', title: 'Reserva de material pendente',
            message: 'O trabalho entrou na fila sem filamento ou peso validos para reservar material.',
            entityType: 'print_job', entityId: String(inserted.rows[0].id), dedupeKey: `inventory-reservation-recipe-missing:${inserted.rows[0].id}`
          }, client)
        }
      }
    })

    return sendPrintJobs(req, res, 201)
  }

  const data = getTenantData(tenantId)
  const product = data.products.find((item) => itemId(item) === String(body?.productId))
  const printer = data.printers.find((item) => itemId(item) === String(body?.printerId))
  if (!product) return sendJson(res, 404, { error: 'Produto nao encontrado' })
  if (!printer) return sendJson(res, 404, { error: 'Impressora nao encontrada' })
  const { unitsPerRun, runsRequired } = manualRunsForProduct(product, body?.quantity)

  const queued = data.printJobs.filter((item) => String(item.printerId || '') === String(printer.id || '') && item.status === 'queued')
  const usedIds = new Set(data.printJobs.map(itemId))
  const jobs = Array.from({ length: runsRequired }, (_, runIndex) => {
    let id = localId()
    while (usedIds.has(id)) id = String(Number(id) + 1)
    usedIds.add(id)
    return {
      id,
      productId: product.id,
      productName: product.name,
      printerId: printer.id,
      printerName: printer.name,
      agentPrinterId: printer.agentPrinterId || body?.agentPrinterId || '',
      source: body?.source || 'manual',
      title: body?.title || product.name,
      quantity: unitsPerRun,
      priority: queued.length + runsRequired - runIndex,
      status: 'queued',
      notes: manualRunNotes(body?.notes, runIndex, runsRequired, unitsPerRun),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  })
  data.printJobs.unshift(...jobs)

  return sendPrintJobs(req, res, 201)
}

export const handlePrintJobReorder = async (req, res, printJobId) => {
  const body = await readJsonBody(req)
  const direction = String(body?.direction || '').trim()
  const targetId = String(body?.targetId || '').trim()
  const tenantId = await getTenantId(req)

  if (!targetId && !['up', 'down'].includes(direction)) {
    return sendJson(res, 400, { error: 'Direcao da fila invalida.' })
  }

  if (hasDatabase) {
    await withTenant(tenantId, async (client) => {
      const jobResult = await client.query(
        `select id, order_id, printer_id, agent_printer_id, status
           from print_jobs
          where tenant_id = $1
            and id = $2
          limit 1
          for update`,
        [tenantId, printJobId]
      )

      const job = jobResult.rows[0]
      if (!job) throw new Error('Registro nao encontrado')
      if (job.status !== 'queued') throw new Error('Somente itens pendentes podem ter a ordem alterada.')

      const queueResult = await client.query(
        `select id
           from print_jobs
          where tenant_id = $1
            and printer_id is not distinct from $2::bigint
            and agent_printer_id is not distinct from $3::bigint
            and status = 'queued'
          order by priority desc, created_at asc
          for update`,
        [tenantId, job.printer_id, job.agent_printer_id]
      )

      const queue = reorderQueueIds(queueResult.rows.map((row) => String(row.id)), printJobId, { direction, targetId })

      for (let currentIndex = 0; currentIndex < queue.length; currentIndex += 1) {
        await client.query(
          'update print_jobs set priority = $3, updated_at = now() where tenant_id = $1 and id = $2',
          [tenantId, queue[currentIndex], queue.length - currentIndex]
        )
      }
    })

    return sendPrintJobs(req, res)
  }

  const list = await localPrintJobs(req)
  const job = findLocalJob(list, printJobId)
  if (!job) return sendJson(res, 404, { error: 'Item da fila nao encontrado' })
  if (job.status !== 'queued') return sendJson(res, 400, { error: 'Somente itens pendentes podem ter a ordem alterada.' })

  const queue = list
    .filter((item) => String(item.printerId || '') === String(job.printerId || '') && String(item.agentPrinterId || '') === String(job.agentPrinterId || '') && item.status === 'queued')
    .sort(queuedSort)
  const orderedIds = reorderQueueIds(queue.map(itemId), printJobId, { direction, targetId })
  if (orderedIds.join(',') !== queue.map(itemId).join(',')) {
    const orderedItems = orderedIds.map((id) => queue.find((item) => itemId(item) === id)).filter(Boolean)
    orderedItems.forEach((item, currentIndex) => {
      item.priority = queue.length - currentIndex
      item.updatedAt = new Date().toISOString()
    })
  }

  return sendPrintJobs(req, res)
}

export const handlePrintJobMovePrinter = async (req, res, printJobId) => {
  const body = await readJsonBody(req)
  const tenantId = await getTenantId(req)
  const printerId = intOrNull(body?.printerId)
  const agentPrinterId = intOrNull(body?.agentPrinterId)

  if (!printerId) {
    return sendJson(res, 400, { error: 'Impressora obrigatoria.' })
  }

  if (hasDatabase) {
    await withTenant(tenantId, async (client) => {
      const jobResult = await client.query(
        `select id, status
           from print_jobs
          where tenant_id = $1
            and id = $2
          limit 1
          for update`,
        [tenantId, printJobId]
      )

      const job = jobResult.rows[0]
      if (!job) throw new Error('Registro nao encontrado')
      if (!['queued', 'awaiting_confirmation'].includes(job.status)) {
        throw new Error('Somente itens pendentes podem ser movidos para outra impressora.')
      }

      const printer = await client.query(
        'select id from printers where tenant_id = $1 and id = $2 limit 1',
        [tenantId, printerId]
      )

      if (!printer.rowCount) throw new Error('Registro nao encontrado')

      if (agentPrinterId) {
        const agentPrinter = await client.query(
          `select id
             from agent_printers
            where tenant_id = $1
              and id = $2
              and printer_id is not distinct from $3::bigint
            limit 1`,
          [tenantId, agentPrinterId, printerId]
        )

        if (!agentPrinter.rowCount) throw new Error('Registro nao encontrado')
      }

      const priorityResult = await client.query(
        `select coalesce(max(priority), 0) + 1 as next_priority
           from print_jobs
          where tenant_id = $1
            and printer_id is not distinct from $2::bigint
            and status = 'queued'`,
        [tenantId, printerId]
      )

      await client.query(
        `update print_jobs
            set printer_id = $3,
                agent_printer_id = $4,
                priority = $5,
                updated_at = now()
          where tenant_id = $1
            and id = $2`,
        [tenantId, printJobId, printerId, agentPrinterId, Number(priorityResult.rows[0]?.next_priority || 1)]
      )
    })

    return sendPrintJobs(req, res)
  }

  const data = getTenantData(tenantId)
  const job = findLocalJob(data.printJobs, printJobId)
  const printer = data.printers.find((item) => itemId(item) === String(body?.printerId))
  if (!job) return sendJson(res, 404, { error: 'Item da fila nao encontrado' })
  if (!printer) return sendJson(res, 404, { error: 'Impressora nao encontrada' })
  if (!['queued', 'awaiting_confirmation'].includes(String(job.status || ''))) {
    return sendJson(res, 400, { error: 'Somente itens pendentes podem ser movidos para outra impressora.' })
  }

  const queued = data.printJobs.filter((item) => String(item.printerId || '') === String(printer.id || '') && item.status === 'queued')
  job.printerId = printer.id
  job.printerName = printer.name
  job.agentPrinterId = printer.agentPrinterId || ''
  job.priority = queued.length + 1
  job.updatedAt = new Date().toISOString()

  return sendPrintJobs(req, res)
}

export const handlePrintJobCancel = async (req, res, printJobId) => {
  const tenantId = await getTenantId(req)
  const body = await readJsonBody(req)
  const confirmNotStarted = body?.confirmNotStarted === true

  if (hasDatabase) {
    await withTenant(tenantId, async (client) => {
      const result = await client.query(
        `update print_jobs
            set status = 'cancelled',
                cancelled_at = coalesce(cancelled_at, now()),
                updated_at = now()
          where tenant_id = $1
            and id = $2
            and $3::boolean = false
            and status in ('awaiting_confirmation', 'queued', 'printing', 'paused')
          returning id`,
        [tenantId, printJobId, confirmNotStarted]
      )

      if (!result.rowCount) throw new Error('Registro nao encontrado')
      await releaseProductionMaterialReservation({
        client, tenantId, printJobId,
        reason: 'Trabalho cancelado antes da conclusao.'
      })
    })

    return sendPrintJobs(req, res)
  }

  const list = await localPrintJobs(req)
  const job = findLocalJob(list, printJobId)
  if (confirmNotStarted || !job || !['awaiting_confirmation', 'queued', 'printing', 'paused'].includes(String(job.status || ''))) {
    return sendJson(res, 404, { error: 'Item da fila nao encontrado ou nao pode ser cancelado.' })
  }

  job.status = 'cancelled'
  job.cancelledAt ||= new Date().toISOString()
  job.updatedAt = new Date().toISOString()
  return sendPrintJobs(req, res)
}

export const handlePrintJobStartReconciliationContext = async (req, res, printJobId) => {
  const user = await getAuthUser(req)
  if (!user?.id || !user.tenantId) return sendJson(res, 401, { error: 'Autenticacao obrigatoria.' })
  if (!canAccessRequest(user, 'GET', '/api/print-jobs/reconcile-start')) {
    return sendJson(res, 403, { error: 'Sem permissao para consultar inicio de impressao.' })
  }
  if (!hasDatabase) return sendJson(res, 409, { error: 'A reconciliacao exige banco de dados.' })
  if (typeof printJobId !== 'string' || !/^[1-9]\d{0,18}$/.test(printJobId) || BigInt(printJobId) > 9223372036854775807n) {
    return sendJson(res, 400, { error: 'Identificador de trabalho invalido.' })
  }
  // One statement reads a consistent snapshot. Eligibility is advisory: this
  // endpoint neither checks the Agent's local journal nor authorizes a command.
  const job = await withTenant(user.tenantId, async client => {
    const result = await client.query(
      `select j.id, j.status, j.agent_printer_id, ap.agent_id, a.status as agent_status, a.runtime_health,
              extract(epoch from coalesce(a.secret_rotated_at, a.created_at)) * 1000 as credential_changed_at_ms,
              floor(extract(epoch from clock_timestamp()) * 1000)::bigint as now_ms,
              s.id as start_command_id, s.agent_id as start_agent_id, s.status as start_status,
              s.payload->>'agentPrinterId' as start_printer_id,
              jsonb_typeof(s.payload->'agentPrinterId') as start_printer_id_type,
              s.result->'success' as start_success, s.result->'result'->'success' as start_nested_success,
              s.result->'result'->>'startConfirmation' as start_confirmation,
              r.id as reconciliation_id, r.status as reconciliation_status,
              r.payload->>'startCommandId' as reconciliation_start_command_id,
              exists (select 1 from agent_commands c where c.tenant_id = j.tenant_id
                       and c.command = 'reconcile_print_start' and c.payload->>'printJobId' = j.id::text
                       and c.status in ('pending', 'running')) as pending_reconciliation,
              exists (select 1 from agent_commands c where c.tenant_id = j.tenant_id
                       and c.command = 'reconcile_print_start' and c.payload->>'printJobId' = j.id::text
                       and c.payload->>'startCommandId' = s.id::text) as same_attempt_reconciliation
         from print_jobs j
         left join agent_printers ap on ap.tenant_id = j.tenant_id and ap.id = j.agent_printer_id
         left join agents a on a.tenant_id = ap.tenant_id and a.id = ap.agent_id
         left join lateral (select c.id, c.agent_id, c.status, c.payload, c.result from agent_commands c
                            where c.tenant_id = j.tenant_id and c.command = 'start_print'
                              and coalesce(nullif(c.payload->>'printJobId', ''), c.payload->'job'->>'id') = j.id::text
                            order by c.id desc limit 1) s on true
         left join lateral (select c.id, c.status, c.payload from agent_commands c
                            where c.tenant_id = j.tenant_id and c.command = 'reconcile_print_start'
                              and c.payload->>'printJobId' = j.id::text
                            order by c.id desc limit 1) r on true
        where j.tenant_id = $1 and j.id = $2`,
      [user.tenantId, printJobId]
    )
    return result.rows[0]
  })
  if (!job) return sendJson(res, 404, { error: 'Registro nao encontrado' })
  const blockers = []
  const stringOrNull = value => value == null ? null : String(value)
  const startCommandId = stringOrNull(job.start_command_id)
  if (job.status !== 'starting') blockers.push('JOB_NOT_STARTING')
  if (!job.agent_id || !job.agent_printer_id || job.agent_status === 'revoked') blockers.push('AGENT_BINDING_UNAVAILABLE')
  // Numeric legacy JSON ids are accepted only when JS can read them exactly,
  // matching the creation handler's identity check without rounding a bigint.
  const readablePrinterId = job.start_printer_id_type === 'string' ||
    job.start_printer_id_type === 'number' && Number.isSafeInteger(Number(job.start_printer_id))
  if (!startCommandId || stringOrNull(job.start_agent_id) !== stringOrNull(job.agent_id) ||
      !readablePrinterId || job.start_printer_id !== stringOrNull(job.agent_printer_id)) {
    blockers.push('START_IDENTITY_UNAVAILABLE')
  }
  if (!startCommandId || job.start_status !== 'completed' || job.start_success === false ||
      job.start_nested_success === false || job.start_confirmation !== 'unconfirmed') {
    blockers.push('START_NOT_ELIGIBLE')
  }
  if (job.pending_reconciliation) blockers.push('RECONCILIATION_PENDING')
  if (job.same_attempt_reconciliation || startCommandId && job.reconciliation_start_command_id === startCommandId) {
    blockers.push('RECONCILIATION_ALREADY_REQUESTED')
  }
  const recordedAtMs = job.runtime_health?.recordedAtMs
  const databaseNowMs = Number(job.now_ms)
  const credentialChangedAtMs = job.credential_changed_at_ms == null ? NaN : Number(job.credential_changed_at_ms)
  const offlineAfterMs = Number.isFinite(env.agentOfflineAfterMs) ? Math.max(30_000, env.agentOfflineAfterMs) : 90_000
  if (job.agent_status !== 'online' || job.runtime_health?.capabilities?.reconcilePrintStart !== 1 ||
      !Number.isSafeInteger(recordedAtMs) || !Number.isSafeInteger(databaseNowMs) ||
      !Number.isFinite(credentialChangedAtMs) || recordedAtMs < Math.ceil(credentialChangedAtMs) ||
      recordedAtMs > databaseNowMs || databaseNowMs - recordedAtMs > offlineAfterMs) {
    blockers.push('AGENT_CAPABILITY_UNAVAILABLE')
  }
  return sendJson(res, 200, {
    printJobId: String(job.id), status: job.status,
    agentId: stringOrNull(job.agent_id), agentPrinterId: stringOrNull(job.agent_printer_id),
    currentStart: startCommandId ? { commandId: startCommandId, status: job.start_status, startConfirmation: job.start_confirmation } : null,
    reconciliation: job.reconciliation_id == null ? null : {
      commandId: String(job.reconciliation_id), startCommandId: stringOrNull(job.reconciliation_start_command_id), status: job.reconciliation_status
    },
    eligibility: { eligible: blockers.length === 0, blockers },
    safety: { submissionEnabled: false, localIdentityVerified: false, requiresPrinterStoppedConfirmation: true, productionOutcomeResolved: false }
  })
}

export const handlePrintJobStartReconciliation = async (req, res, printJobId) => {
  const user = await getAuthUser(req)
  if (!user?.id || !user.tenantId) return sendJson(res, 401, { error: 'Autenticacao obrigatoria.' })
  if (!canAccessRequest(user, 'POST', '/api/print-jobs/reconcile-start')) {
    return sendJson(res, 403, { error: 'Sem permissao para reconciliar inicio de impressao.' })
  }
  if (!hasDatabase) return sendJson(res, 409, { error: 'A reconciliacao exige banco de dados.' })
  const body = await readJsonBody(req)
  const validId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) &&
    BigInt(value).toString() === value && BigInt(value) <= 9223372036854775807n
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
  if (![printJobId, body?.agentId, body?.agentPrinterId, body?.startCommandId].every(validId) ||
      body?.outcome !== 'verified_stopped' || body?.confirmPrinterStopped !== true || reason.length < 10 || reason.length > 1000) {
    return sendJson(res, 400, { error: 'Informe identidades validas, motivo e confirmacao explicita de impressora parada.' })
  }
  const tenantId = user.tenantId
  const conflict = message => Object.assign(new Error(message), { statusCode: 409 })
  try {
    const result = await withTenant(tenantId, async client => {
      // Serialize requests with start creation and metrics using the job lock.
      // No physical command, business conclusion or inventory effect is inferred.
      const job = await client.query(
        `select j.id, j.status, now() as requested_at
           from print_jobs j
           join agent_printers ap on ap.tenant_id = j.tenant_id and ap.id = j.agent_printer_id
           join agents a on a.tenant_id = ap.tenant_id and a.id = ap.agent_id
          where j.tenant_id = $1 and j.id = $2 and a.id = $3 and ap.id = $4
            and a.status <> 'revoked'
          for update of j`,
        [tenantId, printJobId, body.agentId, body.agentPrinterId]
      )
      if (!job.rowCount) throw Object.assign(new Error('Registro nao encontrado'), { statusCode: 404 })
      const startResult = await client.query(
        `select id, agent_id, payload, status, result
           from agent_commands
          where tenant_id = $1 and command = 'start_print'
            and coalesce(nullif(payload->>'printJobId', ''), payload->'job'->>'id') = $2::text
          order by id desc limit 1`,
        [tenantId, printJobId]
      )
      const start = startResult.rows[0]
      if (!start || String(start.id) !== body.startCommandId || String(start.agent_id) !== body.agentId ||
          String(start.payload?.agentPrinterId || '') !== body.agentPrinterId ||
          start.status !== 'completed' || start.result?.success === false || start.result?.result?.success === false ||
          start.result?.result?.startConfirmation !== 'unconfirmed') {
        throw conflict('O comando vigente nao possui inicio incerto concluido elegivel para reconciliacao.')
      }
      const previous = await client.query(
        `select id, agent_id, command, payload, status, created_at, requested_by_user_id
           from agent_commands
          where tenant_id = $1 and command = 'reconcile_print_start'
            and payload->>'printJobId' = $2::text
          order by id desc`,
        [tenantId, printJobId]
      )
      const same = previous.rows.find(command => command.payload?.startCommandId === body.startCommandId)
      if (same) {
        if (String(same.agent_id) !== body.agentId || same.payload?.agentPrinterId !== body.agentPrinterId ||
            same.payload?.outcome !== body.outcome || same.payload?.reason !== reason ||
            String(same.requested_by_user_id) !== String(user.id)) {
          throw conflict('Ja existe uma solicitacao divergente para este comando de inicio.')
        }
        return { command: same, idempotent: true }
      }
      if (previous.rows.some(command => ['pending', 'running'].includes(command.status))) {
        throw conflict('Ja existe uma reconciliacao pendente para este trabalho.')
      }
      if (job.rows[0].status !== 'starting') throw conflict('Este trabalho nao possui inicio incerto pendente.')
      // Lock after the job and replay lookup so heartbeat, rotation and pairing
      // cannot replace the capability between this check and command insertion.
      const agentResult = await client.query(
        `select status, runtime_health,
                extract(epoch from coalesce(secret_rotated_at, created_at)) * 1000 as credential_changed_at_ms
           from agents
          where tenant_id = $1 and id = $2
          for update`,
        [tenantId, body.agentId]
      )
      // Read the database clock after acquiring the row lock: a wait for another
      // transaction must not extend the lifetime of an old health snapshot.
      const clock = await client.query(`select floor(extract(epoch from clock_timestamp()) * 1000)::bigint as now_ms`)
      const agent = agentResult.rows[0]
      const recordedAtMs = agent?.runtime_health?.recordedAtMs
      const databaseNowMs = Number(clock.rows[0]?.now_ms)
      const credentialChangedAtMs = agent?.credential_changed_at_ms == null ? NaN : Number(agent.credential_changed_at_ms)
      const offlineAfterMs = Number.isFinite(env.agentOfflineAfterMs) ? Math.max(30_000, env.agentOfflineAfterMs) : 90_000
      if (agent?.status !== 'online' || agent.runtime_health?.capabilities?.reconcilePrintStart !== 1 ||
          !Number.isSafeInteger(recordedAtMs) || !Number.isSafeInteger(databaseNowMs) ||
          !Number.isFinite(credentialChangedAtMs) || recordedAtMs < Math.ceil(credentialChangedAtMs) ||
          recordedAtMs > databaseNowMs || databaseNowMs - recordedAtMs > offlineAfterMs) {
        throw conflict('O Agent precisa enviar um heartbeat recente com suporte a reconciliacao antes de uma nova solicitacao.')
      }
      const payload = {
        schemaVersion: 1, tenantId, agentId: body.agentId, agentPrinterId: body.agentPrinterId,
        printJobId, startCommandId: body.startCommandId, outcome: body.outcome, reason,
        requestedByUserId: String(user.id), requestedAt: new Date(job.rows[0].requested_at).toISOString()
      }
      const inserted = await client.query(
        `insert into agent_commands (tenant_id, agent_id, command, payload, status, requested_by_user_id)
         values ($1, $2, 'reconcile_print_start', $3::jsonb, 'pending', $4)
         returning id, command, status, created_at`,
        [tenantId, body.agentId, JSON.stringify(payload), String(user.id)]
      )
      const command = inserted.rows[0]
      await writeAuditEvent(tenantId, {
        action: 'print_job.start_reconciliation_requested', actorType: 'user', actorId: String(user.id),
        entityType: 'print_job', entityId: printJobId,
        details: { ...payload, reconciliationCommandId: String(command.id) }
      }, client)
      return { command, idempotent: false }
    })
    return sendJson(res, result.idempotent ? 200 : 202, {
      idempotent: result.idempotent,
      command: { id: String(result.command.id), type: result.command.command, status: result.command.status, createdAt: result.command.created_at }
    })
  } catch (error) {
    if ([404, 409].includes(error.statusCode)) return sendJson(res, error.statusCode, { error: error.message })
    throw error
  }
}

export const createPrintJobRetry = async ({ client, tenantId, printJobId }) => {
  const source = await client.query(
      `select j.*, coalesce(po.rejected_quantity, 0) as rejected_quantity
         from print_jobs j
         left join production_outputs po on po.tenant_id = j.tenant_id and po.print_job_id = j.id
        where j.tenant_id = $1 and j.id = $2
        limit 1
        for update of j`,
      [tenantId, printJobId]
    )
  const job = source.rows[0]
  const retryQuantity = Number(job?.quantity || 0)
  const hasRejectedOutput = job?.status === 'completed' && Number(job.rejected_quantity || 0) > 0
  if (!job || (!['failed', 'cancelled'].includes(String(job.status)) && !hasRejectedOutput)) {
    throw new Error('Somente uma impressao falha, cancelada ou um lote refugado pode ser tentado novamente.')
  }
  const existing = await client.query(
      `select id from print_jobs
        where tenant_id = $1 and retry_of_job_id = $2
          and status in ('awaiting_confirmation', 'queued', 'starting', 'printing', 'paused')
        limit 1`,
      [tenantId, printJobId]
    )
  if (existing.rowCount) throw new Error('Ja existe uma nova tentativa ativa para este trabalho.')

  const priority = await client.query(
      `select coalesce(max(priority), 0) + 1 as next_priority
         from print_jobs where tenant_id = $1 and printer_id is not distinct from $2::bigint and status = 'queued'`,
      [tenantId, job.printer_id]
    )
  const inserted = await client.query(
      `insert into print_jobs (
         tenant_id, order_id, tracked_sale_id, product_id, printer_id, agent_printer_id,
         fulfillment_plan_id, retry_of_job_id, source, title, quantity, priority, status, notes
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, 'retry', $9, $10, $11, 'queued', $12)
       returning id`,
      [tenantId, job.order_id, job.tracked_sale_id, job.product_id, job.printer_id, job.agent_printer_id,
        job.fulfillment_plan_id, job.id, job.title, retryQuantity, Number(priority.rows[0]?.next_priority || 1),
        `Nova tentativa do trabalho #${job.id}. ${String(job.notes || '').trim()}`.trim()]
    )
  await reserveProductionMaterial({ client, tenantId, printJobId: inserted.rows[0].id, productId: job.product_id, quantity: retryQuantity })
  return { printJobId: inserted.rows[0].id, retryOfJobId: job.id, quantity: retryQuantity }
}

export const handlePrintJobRetry = async (req, res, printJobId) => {
  const tenantId = await getTenantId(req)
  if (!hasDatabase) return sendJson(res, 409, { error: 'A nova tentativa exige banco de dados.' })
  await withTenant(tenantId, (client) => createPrintJobRetry({ client, tenantId, printJobId }))
  return sendPrintJobs(req, res, 201)
}

export const handlePrintJobApprove = async (req, res, printJobId) => {
  const tenantId = await getTenantId(req)

  if (hasDatabase) {
    await withTenant(tenantId, async (client) => {
      const jobResult = await client.query(
        `select id, order_id, printer_id, agent_printer_id, status
           from print_jobs
          where tenant_id = $1
            and id = $2
          limit 1
          for update`,
        [tenantId, printJobId]
      )

      const job = jobResult.rows[0]
      if (!job) throw new Error('Registro nao encontrado')
      if (job.status !== 'awaiting_confirmation') throw new Error('Este item nao esta aguardando confirmacao.')

      const priorityResult = await client.query(
        `select coalesce(max(priority), 0) + 1 as next_priority
           from print_jobs
          where tenant_id = $1
            and printer_id is not distinct from $2::bigint
            and agent_printer_id is not distinct from $3::bigint
            and status = 'queued'`,
        [tenantId, job.printer_id, job.agent_printer_id]
      )

      await client.query(
        `update print_jobs
            set status = 'queued',
                priority = $3,
                updated_at = now()
          where tenant_id = $1
            and id = $2`,
        [tenantId, printJobId, Number(priorityResult.rows[0]?.next_priority || 1)]
      )
      await syncOrderStatusFromPrintJob(client, tenantId, job.order_id, 'Producao', printJobId)
    })

    return sendPrintJobs(req, res)
  }

  const list = await localPrintJobs(req)
  const job = findLocalJob(list, printJobId)
  if (!job) return sendJson(res, 404, { error: 'Item da fila nao encontrado' })
  if (job.status !== 'awaiting_confirmation') {
    return sendJson(res, 400, { error: 'Este item nao esta aguardando confirmacao.' })
  }

  const queued = list.filter((item) =>
    String(item.printerId || '') === String(job.printerId || '') &&
    String(item.agentPrinterId || '') === String(job.agentPrinterId || '') &&
    item.status === 'queued'
  )

  job.status = 'queued'
  job.priority = queued.length + 1
  job.updatedAt = new Date().toISOString()
  syncLocalOrderStatus(tenantId, job.orderId, 'Producao')
  return sendPrintJobs(req, res)
}

export const handlePrintJobStartManual = async (req, res, printJobId) => {
  const tenantId = await getTenantId(req)

  if (hasDatabase) {
    await withTenant(tenantId, async (client) => {
      await ensureFulfillmentPrintJobMaterial({ client, tenantId, printJobId })

      const result = await client.query(
        `update print_jobs
            set status = 'printing',
                started_at = coalesce(started_at, now()),
                updated_at = now()
          where tenant_id = $1
            and id = $2
            and status = 'queued'
            and not exists (
              select 1
                from print_jobs active
               where active.tenant_id = print_jobs.tenant_id
                 and active.id <> print_jobs.id
                 and active.printer_id is not distinct from print_jobs.printer_id
                 and active.agent_printer_id is not distinct from print_jobs.agent_printer_id
                 and active.status in ('starting', 'printing', 'paused')
            )
          returning id, order_id`,
        [tenantId, printJobId]
      )

      if (!result.rowCount) {
        throw new Error('Esta impressora ja possui uma impressao em andamento ou este item nao esta mais na fila.')
      }
      await syncOrderStatusFromPrintJob(client, tenantId, result.rows[0].order_id, 'Producao', printJobId)
    })

    return sendPrintJobs(req, res)
  }

  const list = await localPrintJobs(req)
  const job = findLocalJob(list, printJobId)
  if (!job) return sendJson(res, 404, { error: 'Item da fila nao encontrado' })
  if (job.status !== 'queued') return sendJson(res, 400, { error: 'Somente itens pendentes podem ser iniciados.' })

  const hasActive = list.some((item) =>
    itemId(item) !== String(printJobId) &&
    String(item.printerId || '') === String(job.printerId || '') &&
    String(item.agentPrinterId || '') === String(job.agentPrinterId || '') &&
    ['starting', 'printing', 'paused'].includes(String(item.status || ''))
  )

  if (hasActive) {
    return sendJson(res, 409, { error: 'Esta impressora ja possui uma impressao em andamento.' })
  }

  job.status = 'printing'
  job.startedAt ||= new Date().toISOString()
  job.updatedAt = new Date().toISOString()
  syncLocalOrderStatus(tenantId, job.orderId, 'Producao')
  return sendPrintJobs(req, res)
}

export const handlePrintJobComplete = async (req, res, printJobId) => {
  const tenantId = await getTenantId(req)
  const user = await getAuthUser(req)

  if (hasDatabase) {
    await withTenant(tenantId, async (client) => {
      const result = await client.query(
        `update print_jobs
            set status = 'completed',
                completed_at = coalesce(completed_at, now()),
                updated_at = now()
          where tenant_id = $1
            and id = $2
            and status in ('printing', 'paused')
          returning id, order_id, product_id, quantity`,
        [tenantId, printJobId]
      )

      if (!result.rowCount) throw new Error('Registro nao encontrado')
      await syncOrderStatusFromPrintJob(client, tenantId, result.rows[0].order_id, 'Impresso', printJobId)

      const productResult = await client.query(
        'select id, name, filament_id, weight, cost_breakdown from products where tenant_id = $1 and id = $2 limit 1',
        [tenantId, result.rows[0].product_id]
      )
      const product = productResult.rows[0]
      const usage = materialUsageForJob(product, result.rows[0].quantity)

      if (!usage.filamentId || usage.grams <= 0) {
        await writeOperationalNotification(tenantId, {
          type: 'inventory.production_recipe_missing', severity: 'warning', title: 'Consumo de material pendente',
          message: 'A impressão foi concluída, mas o produto não possui filamento ou peso válidos para baixar o estoque.',
          entityType: 'print_job', entityId: String(printJobId), dedupeKey: `inventory-recipe-missing:${printJobId}`
        }, client)
        return
      }

      try {
        const reservation = await consumeProductionMaterialReservation({
          client, tenantId, printJobId, grams: usage.grams,
          reason: `Consumo confirmado pela conclusão da impressão #${printJobId}`,
          audit: user ? { actorId: user.id, actorType: 'user' } : null
        })
        if (!reservation.consumed && reservation.reason === 'reservation_missing') {
          await createFilamentMovementWithClient(client, tenantId, usage.filamentId, {
            type: 'out', quantity: usage.grams,
            reason: `Consumo confirmado pela conclusão da impressão #${printJobId}`
          }, user ? { actorId: user.id, actorType: 'user' } : null)
        }
      } catch (error) {
        await markProductionMaterialPending({ client, tenantId, printJobId, grams: usage.grams, error })
        await writeOperationalNotification(tenantId, {
          type: 'inventory.production_consumption_pending', severity: 'warning', title: 'Consumo de material pendente',
          message: `A impressão foi concluída, mas o estoque não foi baixado: ${String(error.message || 'verifique o filamento').slice(0, 260)}`,
          entityType: 'print_job', entityId: String(printJobId), dedupeKey: `inventory-consumption-pending:${printJobId}`
        }, client)
      }
      await createPendingProductionOutput({ client, tenantId, printJobId })
    })

    return sendPrintJobs(req, res)
  }

  const list = await localPrintJobs(req)
  const job = findLocalJob(list, printJobId)
  if (!job || !['printing', 'paused'].includes(String(job.status || ''))) {
    return sendJson(res, 404, { error: 'Item da fila nao encontrado ou nao pode ser concluido.' })
  }

  job.status = 'completed'
  job.completedAt ||= new Date().toISOString()
  job.updatedAt = new Date().toISOString()
  syncLocalOrderStatus(tenantId, job.orderId, 'Impresso')
  const product = getTenantData(tenantId).products.find((item) => itemId(item) === String(job.productId))
  const usage = materialUsageForJob(product, job.quantity)
  const filament = getTenantData(tenantId).filaments.find((item) => itemId(item) === String(usage.filamentId))
  if (filament && usage.grams > 0 && Number(filament.remaining || 0) >= usage.grams) {
    filament.remaining = Number(filament.remaining || 0) - usage.grams
  }
  return sendPrintJobs(req, res)
}

export const handlePrintJobQualityApprove = async (req, res, printJobId) => {
  const tenantId = await getTenantId(req)
  const user = await getAuthUser(req)
  const body = await readJsonBody(req)
  if (!hasDatabase) return sendJson(res, 409, { error: 'A conferencia exige banco de dados.' })
  const result = await withTenant(tenantId, (client) => approveProductionOutput({
    client, tenantId, printJobId, approvedQuantity: body?.approvedQuantity,
    rejectedQuantity: body?.rejectedQuantity,
    audit: user ? { actorId: user.id, actorType: 'user' } : null
  }))
  return sendJson(res, 200, result)
}

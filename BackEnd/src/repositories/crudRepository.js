import { withTenant } from '../db/pool.js'
import { listProducts, createProduct } from './productsRepository.js'
import { listResource } from './appDataRepository.js'
import { blindIndex, encryptField } from '../security/crypto.js'
import { writeAuditEvent } from '../services/operationalEvents.js'
import { recordFinancialSnapshot } from './financialHistoryRepository.js'
import { assertTenantResourceLimit, lockTenantResourceLimit } from '../services/subscriptionEntitlements.js'
import { createSalesFulfillmentPlan } from '../services/salesFulfillment.js'
import { buildExpenseInstallments } from './expensesRepository.js'

const number = (value) => Number(value || 0)
const dateOrNull = (value) => value || null
const textOrNull = (value) => {
  const text = String(value || '').trim()
  return text || null
}
const idOrNull = (value) => {
  const id = Number(value || 0)
  return Number.isFinite(id) && id > 0 ? id : null
}

const isSensitiveAuditField = (field) => /password|token|secret|email|phone|hash|document|cnpj|storage|connection.*key|file_name/i.test(field)
const comparableValue = (value) => JSON.stringify(value ?? null)
export const safeChangedFields = (before, values) => Object.keys(values)
  .filter((field) => !isSensitiveAuditField(field))
  .filter((field) => comparableValue(before?.[field]) !== comparableValue(values[field]))
  .slice(0, 40)

const writeResourceAudit = async (client, tenantId, audit, resource, entityId, changedFields = []) => {
  if (!audit?.actorId) return
  await writeAuditEvent(tenantId, {
    action: audit.action || `${resource}.${audit.operation || 'updated'}`,
    actorType: audit.actorType || 'user',
    actorId: audit.actorId,
    entityType: resource,
    entityId: String(entityId),
    details: { changedFields, ...(audit.details || {}) }
  }, client)
}

const syncPrinterAgentLink = async (
  client,
  tenantId,
  printerId,
  item
) => {
  const agentPrinterId =
    idOrNull(
      item.agentPrinterId
    )

  if (!agentPrinterId) {
    return
  }

  await client.query(
    `
      update agent_printers
      set
        printer_id = $3,
        updated_at = now()
      where tenant_id = $1
        and id = $2
    `,
    [
      tenantId,
      agentPrinterId,
      printerId
    ]
  )
}

const findOrCreateClientId = async (client, tenantId, name, actor = null) => {
  const cleanName = textOrNull(name)
  if (!cleanName) return null

  const existing = await client.query(
    'select id from clients where tenant_id = $1 and (name_hash = $2 or lower(name) = lower($3)) order by created_at asc limit 1',
    [tenantId, blindIndex(cleanName), cleanName]
  )
  if (existing.rows[0]) return { id: existing.rows[0].id, created: false }

  await assertTenantResourceLimit(client, tenantId, 'clients', { actor })

  const created = await client.query(
    `insert into clients (tenant_id, name, name_hash, email, phone)
     values ($1, $2, $3, $4, $5)
     returning id`,
    [tenantId, encryptField(cleanName), blindIndex(cleanName), encryptField('nao-informado'), encryptField('nao-informado')]
  )
  return { id: created.rows[0].id, created: true }
}

const findOrCreateMarketplaceId = async (client, tenantId, name) => {
  const cleanName = textOrNull(name)
  if (!cleanName) return null

  const existing = await client.query(
    'select id from marketplaces where tenant_id = $1 and lower(name) = lower($2) order by created_at asc limit 1',
    [tenantId, cleanName]
  )
  if (existing.rows[0]) return { id: existing.rows[0].id, created: false }

  const created = await client.query(
    `insert into marketplaces (tenant_id, name, short, color, active)
     values ($1, $2, $3, '#1768f2', true)
     on conflict (tenant_id, name) do update set name = excluded.name
     returning id`,
    [tenantId, cleanName, cleanName.slice(0, 2).toUpperCase()]
  )
  return { id: created.rows[0].id, created: true }
}

const resourceConfig = {
  products: {
    table: 'products',
    create: createProduct,
    list: listProducts,
    patch: (item) => ({
      name: item.name,
      subtitle: item.subtitle || '',
      sku: item.sku,
      category: item.category || '',
      description: item.description || '',
      printer_id: idOrNull(item.printerId),
      printer: item.printer || '',
      price: number(item.price),
      weight: number(item.weight),
      print_time: item.time || '',
      layer_height: number(item.layer),
      infill: number(item.infill),
      dimensions: item.dimensions || '',
      print_file_name: item.printFileName || '',
      print_file_format: item.printFileFormat || '',
      print_file_hash: item.printFileHash || '',
      print_file_size_bytes: number(item.printFileSizeBytes),
      print_file_storage_key: item.printFileStorageKey || '',
      print_profile: item.printProfile || {},
      compatibility: item.compatibility || {},
      validation_status: item.validationStatus || 'needs_validation',
      validation_message: item.validationMessage || '',
      filament_id: idOrNull(item.filamentId),
      filament: item.filament || '',
      filament_color: item.filamentColor || '#1768f2',
      packaging_cost: number(item.packaging),
      additional_materials_cost: number(item.materials),
      labor_cost: number(item.labor),
      energy_enabled: item.energy !== false,
      marketplace_fee: number(item.marketplaceFee),
      desired_margin: number(item.desiredMargin),
      cost: number(item.cost),
      profit: number(item.profit),
      margin: number(item.margin),
      cost_breakdown: item.costBreakdown || {},
      status: item.status || 'Ativo',
      thumb: item.thumb || 'vase'
    })
  },
  expenses: {
    table: 'expenses',
    patch: (item) => ({
      description: item.description,
      category: item.category || 'Outros',
      supplier: item.supplier || '',
      amount: number(item.value),
      expense_date: dateOrNull(item.date),
      payment: item.payment || '',
      recurrence: item.recurrence || 'Nao recorrente',
      status: item.status || 'Pago',
      next_due_date: dateOrNull(item.nextDueDate),
      notes: item.notes || ''
    })
  },
  filaments: {
    table: 'filaments',
    patch: (item) => ({
      name: item.name,
      maker: item.maker || '',
      material: item.material || '',
      type: item.type || '',
      color: item.color || '',
      color_hex: item.colorHex || '#ccd3df',
      initial_weight: number(item.initial),
      remaining_weight: number(item.remaining),
      min_stock_weight: Math.max(0, number(item.minStock) || 300),
      cost: number(item.cost),
      supplier: item.supplier || '',
      purchase_date: dateOrNull(item.date),
      status: item.status || 'Em estoque'
    })
  },
  printers: {
    table: 'printers',
    patch: (item) => ({
      name: item.name,
      code: item.code,
      maker: item.maker || '',
      model: item.model || '',
      acquired_at: dateOrNull(item.acquired),
      power_w: number(item.power),
      accumulated_hours: number(item.hours),
      status: item.status || 'Disponivel',
      last_maintenance_at: dateOrNull(item.maintenance),
      serial: item.serial || '',
      location: item.location || '',
      volume: item.volume || '',
      default_filament: item.defaultFilament || '',
      nozzle_mm: number(item.nozzleMm),
      supported_materials: item.supportedMaterials || '',
      min_layer_height: number(item.minLayerHeight),
      max_layer_height: number(item.maxLayerHeight),
      ...(item.agentId !== undefined ? { agent_id: idOrNull(item.agentId) } : {}),
      ...(item.agentPrinterId !== undefined ? { agent_printer_id: idOrNull(item.agentPrinterId) } : {}),
      ...(item.agentConnectionKey !== undefined ? { agent_connection_key: item.agentConnectionKey || '' } : {}),
      ...(item.agentProtocol !== undefined ? { agent_protocol: item.agentProtocol || '' } : {}),
      ...(item.agentConnectionType !== undefined ? { agent_connection_type: item.agentConnectionType || '' } : {})
    })
  },
  marketplaces: {
    table: 'marketplaces',
    patch: (item) => ({
      name: item.name,
      short: item.short || '',
      color: item.color || '#1768f2',
      platform: item.platform || 'custom',
      connection_status: item.connectionStatus || 'manual',
      commission: number(item.commission),
      fixed: number(item.fixed),
      financial: number(item.financial),
      ads: number(item.ads),
      others: number(item.others),
      active: item.active !== false
    })
  },
  clients: {
    table: 'clients',
    patch: (item) => ({
      name: encryptField(item.name),
      name_hash: blindIndex(item.name),
      email: encryptField(item.email || 'nao-informado'),
      phone: encryptField(item.phone || 'nao-informado'),
      client_type: item.type || item.clientType || 'Pessoa Fisica',
      document: encryptField(item.document || ''),
      document_hash: item.document ? blindIndex(item.document) : '',
      zip: encryptField(item.zip || ''),
      address: encryptField(item.address || ''),
      address_number: encryptField(item.number || item.addressNumber || ''),
      complement: encryptField(item.complement || ''),
      district: encryptField(item.district || ''),
      city: encryptField(item.city || ''),
      state: encryptField(item.state || ''),
      origin: item.origin || 'Outro',
      notes: encryptField(item.notes || ''),
      tags: item.tags || '',
      status: item.status || 'active'
    })
  },
  goals: {
    table: 'goals',
    patch: (item) => ({
      name: item.name,
      goal_type: item.goalType || 'revenue',
      current_value: number(item.current),
      target_value: number(item.target),
      color: item.color || '#1768f2',
      icon: item.icon || 'target',
      period_start: dateOrNull(item.periodStart),
      period_end: dateOrNull(item.periodEnd),
      status: item.status || 'Ativa'
    })
  },
  orders: {
    table: 'orders',
    patch: (item) => ({
      external_id: item.id || `PED-${Date.now()}`,
      product_id: idOrNull(item.productId),
      order_date: dateOrNull(item.date),
      product_name: item.product || '',
      quantity: number(item.qty) || 1,
      gross: number(item.gross),
      fee: number(item.fee),
      shipping: number(item.shipping),
      net: number(item.net),
      profit: number(item.profit),
      delivery_tracking_code: item.trackingCode || '',
      packed_at: item.packedAt || null,
      shipped_at: item.shippedAt || null,
      delivered_at: item.deliveredAt || null,
      status: item.status || 'Novo'
      ,sales_channel: item.salesChannel || (String(item.marketplace || '').toLowerCase() === 'manual' ? 'direct' : 'marketplace')
    })
  },
  printJobs: {
    table: 'print_jobs',
    patch: (item) => ({
      order_id: idOrNull(item.orderId),
      tracked_sale_id: idOrNull(item.trackedSaleId),
      product_id: idOrNull(item.productId),
      printer_id: idOrNull(item.printerId),
      agent_printer_id: idOrNull(item.agentPrinterId),
      source: item.source || 'manual',
      title: item.title || item.productName || '',
      quantity: number(item.quantity) || 1,
      priority: number(item.priority),
      status: item.status || 'queued',
      notes: item.notes || '',
      scheduled_at: item.scheduledAt || null,
      started_at: item.startedAt || null,
      completed_at: item.completedAt || null,
      cancelled_at: item.cancelledAt || null
    })
  }
}

const configFor = (resource) => {
  const config = resourceConfig[resource]
  if (!config) throw new Error('Recurso invalido')
  return config
}

const writePatch = async (client, tenantId, resource, item, id = null, actor = null) => {
  const config = configFor(resource)
  if (!id && ['printers', 'clients', 'filaments', 'goals'].includes(resource)) await assertTenantResourceLimit(client, tenantId, resource, { actor })
  if (config.create && !id) {
    const created = await config.create(tenantId, item, { actor })
    return { id: created.id, changedFields: safeChangedFields({}, item) }
  }

  const values = config.patch(item)
  const relatedCreated = []
  if (resource === 'orders') {
    const orderDate = String(values.order_date || '')
    const parsedDate = new Date(`${orderDate}T00:00:00.000Z`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== orderDate) throw new Error('Informe uma data valida para a venda.')
    await lockTenantResourceLimit(client, tenantId, 'ordersMonthly')
    const existingOrder = id
      ? await client.query("select id, to_char(order_date, 'YYYY-MM') = to_char($3::date, 'YYYY-MM') as same_month from orders where tenant_id = $1 and id = $2 limit 1 for update", [tenantId, id, orderDate])
      : await client.query("select id, to_char(order_date, 'YYYY-MM') = to_char($3::date, 'YYYY-MM') as same_month from orders where tenant_id = $1 and external_id = $2 limit 1 for update", [tenantId, values.external_id, orderDate])
    if (!existingOrder.rows[0]?.same_month) await assertTenantResourceLimit(client, tenantId, 'ordersMonthly', { actor, orderDate })
    let clientReference = null
    if (item.clientId) {
      const selectedClient = await client.query('select id from clients where tenant_id = $1 and id = $2 limit 1', [tenantId, idOrNull(item.clientId)])
      clientReference = selectedClient.rows[0] ? { id: selectedClient.rows[0].id, created: false } : null
    } else {
      clientReference = await findOrCreateClientId(client, tenantId, item.client, actor)
    }
    const isDirect = values.sales_channel === 'direct'
    const marketplaceReference = isDirect ? null : await findOrCreateMarketplaceId(client, tenantId, item.marketplace)
    values.client_id = clientReference?.id || null
    values.marketplace_id = marketplaceReference?.id || null
    if (clientReference?.created) relatedCreated.push({ resource: 'clients', id: clientReference.id })
    if (marketplaceReference?.created) relatedCreated.push({ resource: 'marketplaces', id: marketplaceReference.id })
  }
  const keys = Object.keys(values).filter((key) => values[key] !== undefined)
  if (!keys.length) throw new Error('Nenhum dado para salvar')

  if (id) {
    const current = await client.query(`select * from ${config.table} where tenant_id = $1 and id = $2 limit 1`, [tenantId, id])
    if (!current.rowCount) throw new Error('Registro nao encontrado')
    const assignments = keys.map((key, index) => `${key} = $${index + 3}`).join(', ')
    const params = [tenantId, id, ...keys.map((key) => values[key])]
    const result = await client.query(
      `update ${config.table} set ${assignments}${config.table === 'products' || config.table === 'clients' || config.table === 'filaments' || config.table === 'printers' || config.table === 'print_jobs' ? ', updated_at = now()' : ''}
       where tenant_id = $1 and id = $2 returning id`,
      params
    )
    if (!result.rowCount) throw new Error('Registro nao encontrado')
    if (resource === 'printers') {
      await syncPrinterAgentLink(client, tenantId, result.rows[0].id, item)
    }
    if (['filaments', 'printers', 'marketplaces'].includes(resource)) {
      const saved = await client.query(`select * from ${config.table} where tenant_id = $1 and id = $2 limit 1`, [tenantId, result.rows[0].id])
      await recordFinancialSnapshot(client, tenantId, resource, result.rows[0].id, saved.rows[0])
    }
    return { id: result.rows[0].id, changedFields: safeChangedFields(current.rows[0], values), relatedCreated }
  }

  const columns = ['tenant_id', ...keys]
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ')
  const conflictClause = resource === 'orders'
    ? ` on conflict (tenant_id, external_id) do update set ${keys.map((key) => `${key} = excluded.${key}`).join(', ')}`
    : ''
  const result = await client.query(
    `insert into ${config.table} (${columns.join(', ')}) values (${placeholders})${conflictClause} returning id`,
    [tenantId, ...keys.map((key) => values[key])]
  )
  if (resource === 'printers') {
    await syncPrinterAgentLink(client, tenantId, result.rows[0].id, item)
  }
  if (['filaments', 'printers', 'marketplaces'].includes(resource)) {
    const saved = await client.query(`select * from ${config.table} where tenant_id = $1 and id = $2 limit 1`, [tenantId, result.rows[0].id])
    await recordFinancialSnapshot(client, tenantId, resource, result.rows[0].id, saved.rows[0])
  }
  return { id: result.rows[0].id, changedFields: safeChangedFields({}, values), relatedCreated }
}

const writeRelatedAudits = async (client, tenantId, audit, relatedCreated) => {
  for (const related of relatedCreated || []) {
    await writeResourceAudit(client, tenantId, { ...audit, operation: 'created', details: { source: 'orders' } }, related.resource, related.id)
  }
}

export const createResource = async (tenantId, resource, item, audit = null) => {
  await withTenant(tenantId, async (client) => {
    await client.query('insert into tenants (id, name) values ($1, $1) on conflict (id) do nothing', [tenantId])
    const result = await writePatch(client, tenantId, resource, item, null, audit?.actor)
    if (resource === 'orders') {
      const order = await client.query(
        'select id, product_id, quantity, product_name from orders where tenant_id = $1 and id = $2',
        [tenantId, result.id]
      )
      const row = order.rows[0]
      if (row?.product_id) {
        await createSalesFulfillmentPlan({
          client, tenantId, sourceType: 'order', sourceId: row.id,
          productId: row.product_id, requestedQuantity: row.quantity,
          title: row.product_name || 'Pedido manual', notes: 'Atendimento criado para pedido manual.'
        })
      }
    }
    await writeResourceAudit(client, tenantId, { ...audit, operation: 'created' }, resource, result.id, result.changedFields)
    await writeRelatedAudits(client, tenantId, audit, result.relatedCreated)
  })
  return listResource(tenantId, resource)
}

export const createExpenseInstallments = async (tenantId, expense, count, audit = null) => {
  const installments = buildExpenseInstallments(expense, count)
  await withTenant(tenantId, async (client) => {
    await client.query('insert into tenants (id, name) values ($1, $1) on conflict (id) do nothing', [tenantId])
    for (let index = 0; index < installments.length; index += 1) {
      const result = await writePatch(client, tenantId, 'expenses', installments[index])
      await writeResourceAudit(client, tenantId, {
        ...audit,
        operation: 'created',
        details: { installment: index + 1, installmentCount: installments.length }
      }, 'expenses', result.id, result.changedFields)
    }
  })
  return listResource(tenantId, 'expenses')
}

export const updateResource = async (tenantId, resource, id, item, audit = null) => {
  await withTenant(tenantId, async (client) => {
    const result = await writePatch(client, tenantId, resource, item, id, audit?.actor)
    await writeResourceAudit(client, tenantId, { ...audit, operation: 'updated' }, resource, result.id, result.changedFields)
    await writeRelatedAudits(client, tenantId, audit, result.relatedCreated)
  })
  return listResource(tenantId, resource)
}

export const assertResourceBelongsToTenant = async (tenantId, resource, id) => {
  const config = configFor(resource)
  await withTenant(tenantId, async (client) => {
    const result = await client.query(`select id from ${config.table} where tenant_id = $1 and id = $2 limit 1`, [tenantId, id])
    if (!result.rowCount) throw new Error('Registro nao encontrado')
  })
}

export const deleteResource = async (tenantId, resource, id, audit = null) => {
  const config = configFor(resource)
  await withTenant(tenantId, async (client) => {
    const result = await client.query(`delete from ${config.table} where tenant_id = $1 and id = $2`, [tenantId, id])
    if (!result.rowCount) throw new Error('Registro nao encontrado')
    await writeResourceAudit(client, tenantId, { ...audit, operation: 'deleted' }, resource, id)
  })
  return listResource(tenantId, resource)
}

import { env } from '../config/env.js'
import { hasDatabase, query, withTenant } from '../db/pool.js'
import { writeAuditEvent, writeOperationalNotification } from '../services/operationalEvents.js'

const timeoutResult = (message) =>
  JSON.stringify({
    success: false,
    error: message
  })

const appendNoteSql = `
  concat_ws(
    E'\\n',
    nullif(notes, ''),
    $3::text
  )
`

export const runPrintQueueWatchdog = async ({
  now = new Date(),
  commandTimeoutMs = env.printCommandTimeoutMs,
  jobStartTimeoutMs = env.printJobStartTimeoutMs
} = {}) => {
  if (!hasDatabase) {
    return {
      expiredCommands: 0,
      restoredJobs: 0
    }
  }

  const tenants = await query('select id from tenants')
  let expiredCommands = 0
  let restoredJobs = 0
  const commandCutoff = new Date(now.getTime() - commandTimeoutMs)
  const jobCutoff = new Date(now.getTime() - jobStartTimeoutMs)

  for (const tenant of tenants.rows) {
    await withTenant(tenant.id, async (client) => {
      const expired = await client.query(
        `with expired_commands as (
           update agent_commands
              set status = 'failed',
                  result = case when status = 'running' then jsonb_build_object(
                    'success', false,
                    'error', $5::text,
                    'code', 'PRINT_START_UNCONFIRMED',
                    'result', jsonb_build_object('startConfirmation', 'unconfirmed')
                  ) else $4::jsonb end,
                  completed_at = now()
            where tenant_id = $1
              and command = 'start_print'
              and status in ('pending', 'running')
              and coalesce(started_at, created_at) < $2
          returning payload, result
         )
         update print_jobs
            set status = case when exists (
                  select 1 from expired_commands c
                   where c.payload->>'printJobId' = print_jobs.id::text
                     and c.result->>'code' = 'PRINT_START_UNCONFIRMED'
                ) then 'starting' else 'queued' end,
                notes = concat_ws(E'\\n', nullif(notes, ''), case when exists (
                  select 1 from expired_commands c
                   where c.payload->>'printJobId' = print_jobs.id::text
                     and c.result->>'code' = 'PRINT_START_UNCONFIRMED'
                ) then $5::text else $3::text end),
                updated_at = now()
          where tenant_id = $1
            and status = 'starting'
            and id in (
              select nullif(payload->>'printJobId', '')::bigint
                from expired_commands
               where nullif(payload->>'printJobId', '') is not null
            )
          returning id, status`,
        [
          tenant.id,
          commandCutoff,
          'Comando de inicio expirou no Agent. Item devolvido para a fila.',
          timeoutResult('O Agent nao respondeu o inicio da impressao dentro do tempo esperado.'),
          'O comando foi entregue ao Agent, mas sua execucao pode continuar apos o timeout. Aguarde evidencia de encerramento; nao reenvie o arquivo nem inicie nova tentativa.'
        ]
      )

      expiredCommands += expired.rowCount
      restoredJobs += expired.rows.filter(job => job.status === 'queued').length

      for (const job of expired.rows) {
        const printJobId = String(job.id)
        const unconfirmed = job.status === 'starting'
        await writeOperationalNotification(tenant.id, {
          type: unconfirmed ? 'print.start_unconfirmed' : 'print.start_timeout', severity: 'warning',
          title: unconfirmed ? 'Inicio de impressao sem confirmacao' : 'Inicio de impressao expirou',
          message: unconfirmed
            ? 'O comando foi entregue e pode continuar em execucao. O item permanece bloqueado ate haver evidencia de encerramento; nao reenvie o arquivo.'
            : 'O Agent nao confirmou o inicio. O item voltou para a fila para revisao.',
          entityType: 'print_job', entityId: printJobId, dedupeKey: `print-start-timeout:${printJobId}`
        }, client)
        await writeAuditEvent(tenant.id, {
          action: unconfirmed ? 'print_job.start_unconfirmed' : 'print_job.start_timeout',
          actorType: 'system', entityType: 'print_job', entityId: printJobId
        }, client)
      }

      const restored = await client.query(
        `update print_jobs
            set status = 'queued',
                notes = ${appendNoteSql},
                updated_at = now()
          where tenant_id = $1
            and status = 'starting'
            and updated_at < $2
            and not exists (
              select 1
                from agent_commands c
               where c.tenant_id = print_jobs.tenant_id
                 and c.command = 'start_print'
                 and (
                   c.status in ('pending', 'running')
                   or (
                     (c.status = 'completed' or (c.status = 'failed' and c.result->>'code' = 'PRINT_START_UNCONFIRMED'))
                     and c.result->'result'->>'startConfirmation' = 'unconfirmed'
                   )
                 )
                 and c.payload->>'printJobId' = print_jobs.id::text
            )
          returning id`,
        [
          tenant.id,
          jobCutoff,
          'Inicio de impressao ficou travado. Item devolvido para a fila.'
        ]
      )

      restoredJobs += restored.rowCount
      for (const job of restored.rows) {
        const printJobId = String(job.id)
        await writeOperationalNotification(tenant.id, {
          type: 'print.start_timeout', severity: 'warning', title: 'Impressao travada devolvida para a fila',
          message: 'O inicio da impressao nao tinha comando ativo e excedeu o prazo. O item voltou para a fila para revisao.',
          entityType: 'print_job', entityId: printJobId, dedupeKey: `print-job-recovered:${printJobId}`
        }, client)
        await writeAuditEvent(tenant.id, {
          action: 'print_job.recovered_stuck', actorType: 'system', entityType: 'print_job', entityId: printJobId
        }, client)
      }
    })
  }

  return {
    expiredCommands,
    restoredJobs
  }
}

export const startPrintQueueWatchdog = () => {
  if (!hasDatabase || env.printQueueWatchdogIntervalMs <= 0) return null

  const run = async () => {
    try {
      await runPrintQueueWatchdog()
    } catch (error) {
      console.error('[PrintQueueWatchdog] Falha ao verificar fila:', error)
    }
  }

  void run()
  return setInterval(run, env.printQueueWatchdogIntervalMs)
}

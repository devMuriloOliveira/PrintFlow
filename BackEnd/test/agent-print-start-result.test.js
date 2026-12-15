import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { handleAgentCommandComplete, handleAgentPrintJobMetrics, handleAgentCommandsPending } = await import('../src/routes/agents.js')
const { runPrintQueueWatchdog } = await import('../src/jobs/printQueueWatchdog.js')
const { handlePrintJobStartManual, handlePrintJobCancel } = await import('../src/routes/printJobs.js')
const { env } = await import('../src/config/env.js')
const { listResource } = await import('../src/repositories/appDataRepository.js')
// Handler fixtures resolve the tenant through the existing demo resolver;
// session authentication and permissions remain covered by separate suites.
env.allowDemoTenant = true

const rows = (...items) => ({ rowCount: items.length, rows: items })
const request = async (handler, body, id, credentials = true) => {
  const req = Readable.from([JSON.stringify(body)])
  req.headers = credentials ? { 'x-agent-id': '7', 'x-agent-secret': 'fixture-secret', 'x-tenant-id': 'tenant-a' } : {}
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(body) }
  }
  await handler(req, res, id)
  return res
}

// Stateful database double: exercises the real handlers and services, but not
// PostgreSQL locking, SQL syntax or RLS. Filters below model the emitted SQL.
const fixture = (status = 'starting', tenantId = 'tenant-a') => {
  const state = {
    job: { id: '88', tenant_id: tenantId, agent_printer_id: '9', status, notes: 'original', started_at: null, updated_at: 'old' },
    command: { id: '12', tenant_id: 'tenant-a', agent_id: '7', command: 'start_print', status: 'running', started_at: 'now', payload: { printJobId: '88', agentPrinterId: '9' } },
    attempts: [], notifications: [], audits: [], outputs: 0, scopes: [],
    reservation: { tenant_id: tenantId, status: 'active' }, stock: 100, releases: 0
  }
  const execute = async (sql, params = []) => {
    const query = sql.replace(/\s+/g, ' ').trim()
    if (/^(begin|commit|rollback|select set_config)/i.test(query)) {
      if (query.includes('set_config')) state.scopes.push(params[0])
      return rows()
    }
    if (query.includes('from agents')) return rows({ id: '7', tenant_id: 'tenant-a', agent_version: '9.0.0' })
    if (query === 'select id from tenants') return rows({ id: 'tenant-a' })
    if (query.includes('from tenants tenant')) return rows({ billing_enforcement_exempt: true })
    if (query.startsWith('update agent_printers')) return rows({ id: '9', connection_key: 'fixture-printer' })
    if (query.startsWith('update agent_commands')) {
      if (query.includes('coalesce(lease_expires_at')) {
        if (!state.expireCommand || state.command.status !== 'running' || state.command.tenant_id !== params[1]) return rows()
        state.command.status = 'failed'
        state.command.result = JSON.parse(params[2])
        if (state.command.command === 'start_print' && query.includes('PRINT_START_UNCONFIRMED')) {
          state.command.result.code = 'PRINT_START_UNCONFIRMED'
          state.command.result.result = { startConfirmation: 'unconfirmed' }
        }
        return rows()
      }
      if (state.command.status !== 'running') return rows()
      Object.assign(state.command, { status: params[0], result: JSON.parse(params[1]), completed_at: 'done' })
      return rows(state.command)
    }
    if (query.includes('from agent_commands') && query.startsWith('select') && !query.includes('from print_jobs j')) {
      return query.includes("status = 'pending'") ? rows() : rows(state.command)
    }
    if (query.startsWith('insert into operational_notifications')) { state.notifications.push(params); return rows({ id: 1 }) }
    if (query.startsWith('insert into operational_audit_events')) { state.audits.push(params); return rows({ id: 1 }) }
    if (query.startsWith('with expired_commands')) {
      if (!state.expireCommand || !['pending', 'running'].includes(state.command.status) || state.command.tenant_id !== params[0]) return rows()
      const uncertain = state.command.status === 'running' && query.includes('PRINT_START_UNCONFIRMED')
      state.command.status = 'failed'
      state.command.result = uncertain
        ? { success: false, code: 'PRINT_START_UNCONFIRMED', result: { startConfirmation: 'unconfirmed' } }
        : JSON.parse(params[3])
      if (state.job.status !== 'starting' || state.job.tenant_id !== params[0]) return rows()
      state.job.status = uncertain && query.includes("then 'starting'") ? 'starting' : 'queued'
      return rows({ id: state.job.id, status: state.job.status })
    }
    if (query.startsWith('update print_jobs') && query.includes("set status = 'cancelled'")) {
      const commandMatches = state.command.tenant_id === params[0] && state.command.payload.printJobId === state.job.id && state.command.command === 'start_print'
      const uncertain = commandMatches && state.command.result?.result?.startConfirmation === 'unconfirmed' &&
        (state.command.status === 'completed' || (query.includes("latest.status = 'failed'") && state.command.status === 'failed' && state.command.result.code === 'PRINT_START_UNCONFIRMED'))
      const eligible = params[2] === true
        ? query.includes('startConfirmation') && state.job.status === 'starting' && uncertain
        : ['awaiting_confirmation', 'queued', 'printing', 'paused'].includes(state.job.status)
      if (!eligible || state.job.tenant_id !== params[0]) return rows()
      if (state.job.status === 'starting') state.job.notes += '\nCancelamento manual: impressora nao iniciou.'
      state.job.status = 'cancelled'
      return rows({ id: state.job.id })
    }
    if (query.startsWith('update print_jobs') && query.includes("set status = 'printing'")) {
      const commandMatches = state.command.tenant_id === params[0] && state.command.payload.printJobId === state.job.id && state.command.command === 'start_print'
      const uncertain = commandMatches && state.command.result?.result?.startConfirmation === 'unconfirmed' &&
        (state.command.status === 'completed' || (query.includes("latest.status = 'failed'") && state.command.status === 'failed' && state.command.result.code === 'PRINT_START_UNCONFIRMED'))
      const eligible = state.job.status === 'queued' || (query.includes('startConfirmation') && state.job.status === 'starting' && uncertain)
      if (!eligible || state.job.tenant_id !== params[0] || state.conflictingJob) return rows()
      if (state.job.status === 'starting' && query.includes('Confirmacao manual')) state.job.notes += '\nConfirmacao manual do inicio da impressao.'
      state.job.status = 'printing'
      state.job.started_at ||= 'now'
      return rows({ id: state.job.id, order_id: null })
    }
    if (query.startsWith('update print_jobs') && query.includes('not exists')) {
      const active = ['pending', 'running'].includes(state.command.status)
      const unconfirmed = state.command.result?.result?.startConfirmation === 'unconfirmed' &&
        (state.command.status === 'completed' || (query.includes('PRINT_START_UNCONFIRMED') && state.command.result.code === 'PRINT_START_UNCONFIRMED'))
      if (state.job.status !== 'starting' || active || (query.includes('startConfirmation') && unconfirmed)) return rows()
      state.job.status = 'queued'
      return rows({ id: state.job.id })
    }
    if (query.includes('jsonb_agg')) {
      const unconfirmed = query.includes('as start_confirmation') && state.job.status === 'starting' &&
        state.command.tenant_id === state.job.tenant_id && state.command.payload.printJobId === state.job.id &&
        state.command.result?.result?.startConfirmation === 'unconfirmed' &&
        (state.command.status === 'completed' || (query.includes("c.status = 'failed'") && state.command.status === 'failed' && state.command.result.code === 'PRINT_START_UNCONFIRMED'))
      return rows({ ...state.job, ...(unconfirmed ? { start_confirmation: 'unconfirmed' } : {}) })
    }
    if (query.includes('from print_jobs j') && !query.includes('left join products')) {
      return state.job.tenant_id === params[0] ? rows({ ...state.job }) : rows()
    }
    if (query.startsWith('select fulfillment_plan_id, order_id from print_jobs')) return rows({ fulfillment_plan_id: null, order_id: null })
    if (query.includes('left join products')) return rows({ quantity: 1 })
    if (query.includes('from print_job_attempts')) {
      const attempt = state.attempts.find(item => item.key === params[1] || String(item.print_job_id) === String(params[2]) && item.attempt_no === params[3])
      return attempt ? rows(attempt) : rows()
    }
    if (query.startsWith('insert into print_job_attempts')) {
      const attempt = { id: state.attempts.length + 1, print_job_id: params[1], agent_command_id: params[6], attempt_no: params[2], key: params[3], status: params[4], result: JSON.parse(params[5]) }
      state.attempts.push(attempt)
      return rows(attempt)
    }
    if (query.startsWith('update print_job_material_reservations')) {
      if (state.reservation.tenant_id === params[0] && ['active', 'pending'].includes(state.reservation.status)) {
        state.reservation.status = 'released'
        state.releases += 1
        return rows({ id: 1 })
      }
      return rows()
    }
    if (query.startsWith('update print_jobs')) {
      if (state.job.tenant_id !== params[0]) return rows()
      if (query.includes('actual_material_cost')) return rows()
      if (typeof params[2] === 'boolean') {
        const statusFilter = query.split('where')[1]?.match(/status (not )?in \(([^)]+)\)/)
        if (statusFilter) {
          const allowed = [...statusFilter[2].matchAll(/'([^']+)'/g)].map(match => match[1]).includes(state.job.status)
          if (statusFilter[1] ? allowed : !allowed) return rows()
        }
        if (params[2]) { state.job.status = 'printing'; state.job.started_at ||= 'now' }
        else if (state.job.status === 'starting') state.job.status = 'queued'
        if (!params[2]) state.job.notes += params[3]
      } else {
        state.job.status = params[2]
        state.job.actual_print_seconds = params[3]
        state.job.actual_filament_grams = params[4]
      }
      state.job.updated_at = 'now'
      return { rowCount: 1, rows: [] }
    }
    if (query.startsWith('select id, quantity from print_jobs')) return rows({ id: '88', quantity: 1 })
    if (query.startsWith('insert into production_outputs')) { state.outputs += 1; return rows({ id: 1 }) }
    if (query.startsWith('select id, order_id, fulfillment_plan_id')) return rows({ id: '88', order_id: null })
    throw new Error(`Unexpected SQL: ${query}`)
  }
  pool.query = execute
  pool.connect = async () => ({ query: execute, release() {} })
  return state
}

for (const status of ['completed', 'failed', 'cancelled']) {
  test(`late successful start acknowledgment preserves ${status} metrics and terminal job`, async () => {
    const state = fixture()
    const metrics = { status, idempotencyKey: 'agent-12-completion', actualPrintSeconds: 120, actualFilamentGrams: 4 }
    assert.equal((await request(handleAgentPrintJobMetrics, metrics, '88')).status, 200)
    const terminalJob = { ...state.job }

    const response = await request(handleAgentCommandComplete, { success: true, result: { success: true } }, '12')
    assert.equal(response.status, 200)
    assert.equal(response.body.command.status, 'completed')
    assert.deepEqual(state.job, terminalJob)
    assert.equal(state.audits[0][1], 'agent.command.completed')
    assert.equal(state.notifications.length, 0)

    const replay = await request(handleAgentPrintJobMetrics, { ...metrics, commandId: '12', idempotencyKey: `later-${status}` }, '88')
    assert.equal(replay.body.idempotent, true)
    assert.equal(state.attempts.length, 1)
    assert.equal(state.outputs, status === 'completed' ? 1 : 0)
    assert.ok(state.scopes.every(tenant => tenant === 'tenant-a'))
  })
}

test('explicit unconfirmed start stays starting without started notification, including watchdog and replay', async () => {
  const state = fixture()
  const payload = { success: true, result: { success: true, result: { started: false, startConfirmation: 'unconfirmed' } } }
  const initialJob = { ...state.job }
  assert.equal((await request(handleAgentCommandComplete, payload, '12')).status, 200)
  assert.equal(state.command.status, 'completed')
  assert.deepEqual(state.job, initialJob)
  assert.equal(state.notifications.length, 0)
  assert.equal(state.audits.length, 1)

  const watchdog = await runPrintQueueWatchdog({ now: new Date('2030-01-01') })
  assert.equal(watchdog.restoredJobs, 0)
  assert.deepEqual(state.job, initialJob)
  assert.equal((await request(handleAgentCommandComplete, payload, '12')).status, 200)
  assert.equal(state.audits.length, 1)
  assert.equal(state.notifications.length, 0)
})

test('confirmed and legacy start results retain successful printing behavior', async () => {
  for (const result of [{ success: true }, { success: true, result: { started: true } }]) {
    const state = fixture()
    assert.equal((await request(handleAgentCommandComplete, { success: true, result }, '12')).status, 200)
    assert.equal(state.job.status, 'printing')
    assert.equal(state.job.started_at, 'now')
    assert.equal(state.notifications[0][2], 'print.started')
  }
})

test('failed start returns a starting job to queue, but leaves terminal jobs unchanged', async () => {
  for (const status of ['starting', 'completed', 'failed', 'cancelled']) {
    const state = fixture(status)
    const before = { ...state.job }
    assert.equal((await request(handleAgentCommandComplete, { success: false, result: { error: 'rejected' } }, '12')).status, 200)
    if (status === 'starting') assert.equal(state.job.status, 'queued')
    else assert.deepEqual(state.job, before)
    assert.equal(state.notifications[0][2], 'agent.command_failed')
  }
})

test('legacy orphaned starting job is still recovered by watchdog', async () => {
  const state = fixture()
  state.command.status = 'completed'
  state.command.result = { success: true }
  assert.equal((await runPrintQueueWatchdog()).restoredJobs, 1)
  assert.equal(state.job.status, 'queued')
})

test('start result cannot mutate a job in another tenant and requires Agent credentials', async () => {
  const state = fixture('starting', 'tenant-b')
  const before = { ...state.job }
  assert.equal((await request(handleAgentCommandComplete, {}, '12', false)).status, 401)
  assert.equal(state.command.status, 'running')
  assert.equal((await request(handleAgentCommandComplete, { success: true }, '12')).status, 200)
  assert.deepEqual(state.job, before)
})

test('watchdog requeues an expired pending command but retains running delivery as uncertain, including late complete', async () => {
  for (const status of ['pending', 'running']) {
    const state = fixture()
    state.command.status = status
    state.expireCommand = true
    const outcome = await runPrintQueueWatchdog()
    assert.equal(state.command.status, 'failed')
    assert.equal(state.job.status, status === 'pending' ? 'queued' : 'starting')
    assert.equal(outcome.restoredJobs, status === 'pending' ? 1 : 0)
    if (status === 'running') {
      assert.equal(state.command.result.code, 'PRINT_START_UNCONFIRMED')
      assert.equal(state.notifications[0][2], 'print.start_unconfirmed')
      assert.equal((await request(handleAgentCommandComplete, { success: true, result: { success: true } }, '12')).status, 200)
      assert.equal(state.job.status, 'starting')
      assert.equal((await runPrintQueueWatchdog()).restoredJobs, 0)
    }
  }
})

test('uncertain completed starts cannot be manually confirmed or cancelled, including queued printer jobs', async () => {
  for (const printerResult of [{ startConfirmation: 'unconfirmed' }, { startConfirmation: 'unconfirmed', printQueued: true }]) {
    const state = fixture()
    state.command.status = 'completed'
    state.command.result = { result: printerResult }
    await assert.rejects(request(handlePrintJobStartManual, {}, '88'), /impressora ja possui/)
    await assert.rejects(request(handlePrintJobCancel, { confirmNotStarted: true }, '88'), /Registro nao encontrado/)
    assert.equal(state.job.status, 'starting')
    assert.equal(state.reservation.status, 'active')
    assert.equal(state.releases, 0)
    assert.equal((await listResource('tenant-a', 'printJobs'))[0].startConfirmation, undefined)
  }
})

test('legacy queued manual start and cancellation remain available', async () => {
  let state = fixture('queued')
  assert.equal((await request(handlePrintJobStartManual, {}, '88')).status, 200)
  assert.equal(state.job.status, 'printing')
  state = fixture('queued')
  assert.equal((await request(handlePrintJobCancel, {}, '88')).status, 200)
  assert.equal(state.job.status, 'cancelled')
})

for (const [label, expire] of [
  ['watchdog', () => runPrintQueueWatchdog()],
  ['pending commands', () => request(handleAgentCommandsPending, {}, undefined)]
]) {
  test(`${label} retains uncertain running starts without manual reconciliation or requeue`, async () => {
    const state = fixture()
    state.expireCommand = true
    await expire()
    assert.equal(state.command.status, 'failed')
    assert.equal(state.command.result.code, 'PRINT_START_UNCONFIRMED')
    assert.equal(state.job.status, 'starting')
    assert.equal((await runPrintQueueWatchdog()).restoredJobs, 0)
    assert.equal((await listResource('tenant-a', 'printJobs'))[0].startConfirmation, undefined)
    await assert.rejects(request(handlePrintJobStartManual, {}, '88'), /impressora ja possui/)
    await assert.rejects(request(handlePrintJobCancel, { confirmNotStarted: true }, '88'), /Registro nao encontrado/)
    assert.equal(state.reservation.status, 'active')
    assert.equal(state.releases, 0)
    assert.equal((await request(handleAgentCommandComplete, { success: true, result: { success: true } }, '12')).status, 200)
    assert.equal(state.job.status, 'starting')
  })
}

test('pending-command expiration preserves generic failure for other command types and tenant ownership', async () => {
  for (const configure of [
    state => { state.command.command = 'discover_printers' },
    state => { state.command.tenant_id = 'tenant-b' }
  ]) {
    const state = fixture()
    state.expireCommand = true
    configure(state)
    assert.equal((await request(handleAgentCommandsPending, {}, undefined)).status, 200)
    if (state.command.tenant_id === 'tenant-b') assert.equal(state.command.status, 'running')
    else assert.equal(state.command.status, 'failed')
    assert.equal(state.command.result?.code, undefined)
    assert.equal(state.job.status, 'starting')
  }
})

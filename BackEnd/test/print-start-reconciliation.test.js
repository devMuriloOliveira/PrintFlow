import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import test from 'node:test'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { createToken } = await import('../src/auth/token.js')
const routes = await import('../src/routes/printJobs.js')
const { handleRequest } = await import('../src/routes/index.js')
const { env } = await import('../src/config/env.js')
const rows = (...items) => ({ rows: items, rowCount: items.length })
const body = () => ({ agentId: '7', agentPrinterId: '9', startCommandId: '12', outcome: 'verified_stopped', confirmPrinterStopped: true, reason: 'Impressora conferida presencialmente, sem trabalho em andamento.' })

// Stateful pool double: executes the handlers and auth with synthetic records;
// it does not prove PostgreSQL syntax, row locking or production RLS.
const fixture = (options = {}) => {
  const state = {
    role: 'producao', tenant: 'tenant-a', agent: '7', printer: '9', revoked: false,
    job: { id: '88', status: 'starting', tenant_id: 'tenant-a', agent_printer_id: '9' },
    start: { id: '12', agent_id: '7', status: 'completed', payload: { printJobId: '88', agentPrinterId: '9' }, result: { success: true, result: { startConfirmation: 'unconfirmed' } } },
    agentStatus: 'online', runtimeHealth: { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: 1_797_163_200_000 },
    credentialChangedAtMs: 1_797_163_199_000, databaseNowMs: 1_797_163_201_000, capabilityReads: 0,
    commands: [], audits: [], scopes: [], writes: [], ...options
  }
  const execute = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q === 'begin') { state.saved = structuredClone({ commands: state.commands, audits: state.audits }); return rows() }
    if (q === 'rollback') { Object.assign(state, state.saved); return rows() }
    if (q === 'commit') return rows()
    if (q.includes('set_config')) { state.scopes.push(params[0]); return rows() }
    if (q.includes('join tenant_memberships tm')) return rows({ id: '1', tenant_id: 'tenant-a', role: state.role, status: 'active', token_version: 0 })
    if (q.includes('from tenants tenant')) return rows({ billing_enforcement_exempt: true })
    if (q.startsWith('update refresh_tokens')) return rows()
    if (q.includes('from print_jobs j') && q.includes('join agent_printers ap')) {
      if (state.job.tenant_id !== params[0] || state.job.id !== params[1] || state.agent !== params[2] || state.printer !== params[3] || state.revoked || state.job.agent_printer_id !== state.printer) return rows()
      return rows({ ...state.job, requested_at: '2026-12-11T12:00:00.000Z' })
    }
    if (q.includes('from agents') && q.includes('for update')) {
      assert.match(q, /where tenant_id = \$1 and id = \$2 for update/)
      assert.deepEqual(params, ['tenant-a', '7'])
      state.capabilityReads++
      return rows({ status: state.agentStatus, runtime_health: state.runtimeHealth, credential_changed_at_ms: state.credentialChangedAtMs })
    }
    if (q.includes('clock_timestamp()')) return rows({ now_ms: state.databaseNowMs })
    if (q.includes('from agent_commands') && q.includes("command = 'start_print'")) return rows(state.start)
    if (q.includes('from agent_commands') && q.includes("command = 'reconcile_print_start'")) return rows(...state.commands.filter(c => c.payload.printJobId === params[1]))
    if (q.startsWith('insert into agent_commands')) {
      const command = { id: '13', agent_id: params[1], command: 'reconcile_print_start', payload: JSON.parse(params[2]), status: 'pending', requested_by_user_id: params[3], created_at: '2026-12-11T12:00:00.000Z' }
      state.commands.push(command); return rows(command)
    }
    if (q.startsWith('insert into operational_audit_events')) {
      if (state.auditFails) throw new Error('AUDIT_UNAVAILABLE')
      state.audits.push(params); return rows({ id: '14' })
    }
    state.writes.push(q)
    throw new Error(`Unexpected SQL: ${q}`)
  }
  pool.query = execute
  pool.connect = async () => ({ query: execute, release() {} })
  return state
}
const request = async (payload = body(), { role, authenticated = true, router = false, id = '88' } = {}) => {
  const req = Readable.from([JSON.stringify(payload)])
  req.method = 'POST'
  req.url = `/api/print-jobs/${id}/reconcile-start`
  req.headers = { host: 'localhost:3333', ...(authenticated ? { authorization: `Bearer ${createToken({ id: '1', tenantId: 'tenant-a', role: role || 'producao' }, { sessionId: 'fixture-session' })}` } : {}) }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status }, end(data) { this.body = JSON.parse(String(data)); this.emit('finish') } })
  await (router ? handleRequest(req, res) : routes.handlePrintJobStartReconciliation(req, res, id))
  return res
}

test('verified_stopped queues one audited logical request without changing job or inventory', async () => {
  const state = fixture()
  const before = structuredClone(state.job)
  const result = await request({ ...body(), tenantId: 'tenant-b', requestedByUserId: 'attacker' })
  assert.equal(result.status, 202)
  assert.equal(result.body.command.type, 'reconcile_print_start')
  assert.deepEqual(state.job, before)
  assert.equal(state.commands.length, 1)
  const payload = state.commands[0].payload
  assert.deepEqual(payload, { schemaVersion: 1, tenantId: 'tenant-a', agentId: '7', agentPrinterId: '9', printJobId: '88', startCommandId: '12', outcome: 'verified_stopped', reason: body().reason, requestedByUserId: '1', requestedAt: '2026-12-11T12:00:00.000Z' })
  assert.equal(state.commands[0].requested_by_user_id, '1')
  assert.equal(state.audits.length, 1)
  assert.equal(state.audits[0][1], 'print_job.start_reconciliation_requested')
  assert.equal(state.audits[0][3], '1')
  assert.deepEqual(state.writes, [])
  assert.ok(state.scopes.every(value => value === 'tenant-a'))
  assert.equal(JSON.stringify(state.commands).includes('Bearer'), false)
})

test('identical retry returns the existing command and conflicting reason is rejected', async () => {
  const state = fixture()
  assert.equal((await request()).status, 202)
  assert.equal((await request()).status, 200)
  assert.equal((await request({ ...body(), reason: 'Outra declaracao.' })).status, 409)
  assert.equal(state.commands.length, 1)
  assert.equal(state.audits.length, 1)
})

test('another unresolved reconciliation blocks a new request even for a different start', async () => {
  const state = fixture({ commands: [{ id: '10', agent_id: '7', status: 'pending', payload: { printJobId: '88', startCommandId: '11' } }] })
  assert.equal((await request()).status, 409)
  assert.equal(state.commands.length, 1)
})

test('authentication and persisted production permission are required', async () => {
  const state = fixture()
  assert.equal((await request(body(), { authenticated: false })).status, 401)
  state.role = 'usuario'
  assert.equal((await request()).status, 403)
  assert.equal(state.commands.length, 0)
})

test('reason requires ten characters after trimming to match the Agent contract', async () => {
  for (const reason of ['x', '123456789', ' 123456789 ']) {
    const state = fixture()
    assert.equal((await request({ ...body(), reason })).status, 400)
    assert.equal(state.commands.length, 0)
    assert.equal(state.audits.length, 0)
  }
  const state = fixture()
  assert.equal((await request({ ...body(), reason: ' 1234567890 ' })).status, 202)
  assert.equal(state.commands[0].payload.reason, '1234567890')
})

test('validation requires exact explicit confirmation, outcome, reason and text bigint identities', async () => {
  const state = fixture()
  for (const patch of [
    { confirmPrinterStopped: false }, { confirmPrinterStopped: 'true' }, { outcome: 'completed' }, { reason: '' }, { reason: 'x'.repeat(1001) },
    { agentId: 7 }, { agentPrinterId: '09' }, { startCommandId: '9223372036854775808' }, { startCommandId: '12 ' }, { startCommandId: '12\n' }
  ]) assert.equal((await request({ ...body(), ...patch })).status, 400, JSON.stringify(patch))
  assert.equal((await request(body(), { id: '088' })).status, 400)
  assert.equal(state.commands.length, 0)
})

test('tenant, Agent, printer, job and current command identity must match', async () => {
  for (const options of [
    { job: { id: '88', tenant_id: 'tenant-b', agent_printer_id: '9', status: 'starting' } },
    { agent: '8' }, { printer: '10' }, { revoked: true }
  ]) {
    const state = fixture(options)
    assert.equal((await request()).status, 404)
    assert.equal(state.commands.length, 0)
  }
  for (const patch of [{ id: '14' }, { agent_id: '8' }, { payload: { printJobId: '88', agentPrinterId: '10' } }]) {
    const state = fixture()
    Object.assign(state.start, patch)
    assert.equal((await request()).status, 409)
    assert.equal(state.commands.length, 0)
  }
})

test('command identities beyond JavaScript safe integer retain exact digits', async () => {
  const state = fixture()
  state.start.id = '9007199254740993'
  assert.equal((await request({ ...body(), startCommandId: state.start.id })).status, 202)
  assert.equal(state.commands[0].payload.startCommandId, '9007199254740993')
})

test('timeout failed, pending, running and confirmed starts cannot be manually released', async () => {
  for (const status of ['failed', 'pending', 'running']) {
    const state = fixture()
    state.start.status = status
    state.start.result.code = 'PRINT_START_UNCONFIRMED'
    assert.equal((await request()).status, 409)
    assert.equal(state.commands.length, 0)
  }
  const state = fixture()
  state.start.result.result.startConfirmation = 'confirmed'
  assert.equal((await request()).status, 409)
  state.start.result.result.startConfirmation = 'unconfirmed'
  state.start.result.success = false
  assert.equal((await request()).status, 409)
  state.start.result.success = true
  state.job.status = 'completed'
  assert.equal((await request()).status, 409)
})

test('failed audit rolls back the logical command and preserves the uncertain job', async () => {
  const state = fixture({ auditFails: true })
  await assert.rejects(request(), /AUDIT_UNAVAILABLE/)
  assert.equal(state.commands.length, 0)
  assert.equal(state.audits.length, 0)
  assert.equal(state.job.status, 'starting')
})

test('registered HTTP route uses human production authorization and returns accepted command', async () => {
  const state = fixture()
  assert.equal((await request(body(), { router: true })).status, 202)
  assert.equal(state.commands.length, 1)
})

test('new reconciliation requires exact capability and exclusive fresh health even when last seen is current', async () => {
  const base = { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: 1_797_163_200_000 }
  for (const runtimeHealth of [null, {}, [],
    { ...base, capabilities: { reconcilePrintStart: '1' } },
    { ...base, capabilities: { reconcilePrintStart: true } },
    { ...base, capabilities: { reconcilePrintStart: 2 } },
    { ...base, recordedAtMs: undefined }, { ...base, recordedAtMs: '1797163200000' },
    { ...base, recordedAtMs: 1_797_163_201_001 }, { ...base, recordedAtMs: NaN },
    { ...base, recordedAtMs: 1_797_163_200_000.5 },
    { ...base, recordedAtMs: 1_797_163_201_000 - env.agentOfflineAfterMs - 1 }]) {
    const state = fixture({ runtimeHealth, credentialChangedAtMs: 0 })
    assert.equal((await request()).status, 409, JSON.stringify(runtimeHealth))
    assert.equal(state.capabilityReads, 1)
    assert.equal(state.commands.length, 0)
    assert.equal(state.audits.length, 0)
    assert.equal(state.job.status, 'starting')
  }
})

test('offline Agent, rotated credentials and re-paired Agent require a new health snapshot', async () => {
  for (const options of [
    { agentStatus: 'offline' }, { agentStatus: 'revoked' },
    { credentialChangedAtMs: 1_797_163_200_001 },
    { credentialChangedAtMs: '1797163200000.001' },
    { credentialChangedAtMs: null },
    { runtimeHealth: { recordedAtMs: 1_797_163_200_000 } }
  ]) {
    const state = fixture(options)
    assert.equal((await request()).status, 409)
    assert.equal(state.commands.length, 0)
    assert.equal(state.audits.length, 0)
  }
  const state = fixture({ credentialChangedAtMs: 1_797_163_200_001,
    runtimeHealth: { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: 1_797_163_200_002 } })
  assert.equal((await request()).status, 202)
  assert.equal(state.commands.length, 1)
})

test('replay of an existing command does not require a fresh or online Agent', async () => {
  const state = fixture()
  assert.equal((await request()).status, 202)
  state.agentStatus = 'offline'
  state.runtimeHealth = null
  state.credentialChangedAtMs = state.databaseNowMs + 1
  state.commands[0].status = 'completed'
  const replay = await request()
  assert.equal(replay.status, 200)
  assert.equal(replay.body.idempotent, true)
  assert.equal(state.commands.length, 1)
  assert.equal(state.audits.length, 1)
  assert.equal(state.capabilityReads, 1)
})

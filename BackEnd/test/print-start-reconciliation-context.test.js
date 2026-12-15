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
const { handleRequest } = await import('../src/routes/index.js')
const rows = (...items) => ({ rows: items, rowCount: items.length })
const fixture = (patch = {}) => {
  const state = {
    role: 'producao', tenantId: 'tenant-a', queries: [], scopes: [],
    job: {
      id: '88', status: 'starting', agent_printer_id: '9', agent_id: '7', agent_status: 'online',
      runtime_health: { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: 1_797_163_200_000 },
      credential_changed_at_ms: '1797163199000', now_ms: '1797163201000',
      start_command_id: '12', start_agent_id: '7', start_printer_id: '9', start_printer_id_type: 'string',
      start_status: 'completed', start_success: true, start_nested_success: true, start_confirmation: 'unconfirmed',
      reconciliation_id: null, pending_reconciliation: false, ...patch
    }
  }
  const execute = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    state.queries.push(q)
    if (['begin', 'commit', 'rollback'].includes(q)) return rows()
    if (q.includes('set_config')) { state.scopes.push(params[0]); return rows() }
    if (q.includes('join tenant_memberships tm')) return rows({ id: '1', tenant_id: 'tenant-a', role: state.role, status: 'active', token_version: 0 })
    if (q.includes('from tenants tenant')) return rows({ billing_enforcement_exempt: true })
    if (q.startsWith('update refresh_tokens')) return rows()
    if (q.includes('from print_jobs j') && q.includes('left join lateral')) {
      assert.deepEqual(params, ['tenant-a', state.requestId || '88'])
      assert.match(q, /where j\.tenant_id = \$1 and j\.id = \$2/)
      assert.match(q, /c\.tenant_id = j\.tenant_id/g)
      assert.match(q, /order by c\.id desc limit 1/g)
      return state.tenantId === params[0] && state.job.id === params[1] ? rows(state.job) : rows()
    }
    throw new Error(`Unexpected SQL: ${q}`)
  }
  pool.query = execute
  pool.connect = async () => ({ query: execute, release() {} })
  return state
}

const request = async ({ authenticated = true, id = '88', method = 'GET' } = {}) => {
  const req = Readable.from([])
  req.method = method
  req.url = `/api/print-jobs/${id}/reconcile-start`
  req.headers = { host: 'localhost:3333', ...(authenticated ? { authorization: `Bearer ${createToken({ id: '1', tenantId: 'tenant-a', role: 'owner' }, { sessionId: 'fixture-session' })}` } : {}) }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = Object.assign(new EventEmitter(), {
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(data) { this.body = JSON.parse(String(data)); this.emit('finish') }
  })
  await handleRequest(req, res)
  return res
}

test('HTTP context exposes the current attempt and advisory eligibility without enabling submission or mutating production', async () => {
  const state = fixture()
  const before = structuredClone(state.job)
  const response = await request()
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    printJobId: '88', status: 'starting', agentId: '7', agentPrinterId: '9',
    currentStart: { commandId: '12', status: 'completed', startConfirmation: 'unconfirmed' },
    reconciliation: null,
    eligibility: { eligible: true, blockers: [] },
    safety: { submissionEnabled: false, localIdentityVerified: false, requiresPrinterStoppedConfirmation: true, productionOutcomeResolved: false }
  })
  assert.deepEqual(state.job, before)
  assert.equal(response.headers['Cache-Control'], 'no-store')
  assert.ok(state.scopes.length > 0 && state.scopes.every(value => value === 'tenant-a'))
  assert.equal(state.queries.some(q => /^(insert|delete|update (?!refresh_tokens))/i.test(q)), false)
})

test('HTTP context uses persisted read permission and authenticated tenant, and POST remains unavailable', async () => {
  const state = fixture()
  assert.equal((await request({ authenticated: false })).status, 401)
  state.role = 'financeiro'
  assert.equal((await request()).status, 403)
  state.role = 'usuario'
  assert.equal((await request()).status, 200)
  state.tenantId = 'tenant-b'
  assert.equal((await request()).status, 404)
  state.tenantId = 'tenant-a'
  state.role = 'producao'
  assert.equal((await request({ method: 'POST' })).status, 404)
})

test('HTTP context validates bigint text ids without lossy number conversion', async () => {
  const state = fixture({ id: '9007199254740993', agent_id: '9007199254740995', agent_printer_id: '9007199254740997',
    start_command_id: '9223372036854775807', start_agent_id: '9007199254740995', start_printer_id: '9007199254740997' })
  state.requestId = state.job.id
  const response = await request({ id: state.job.id })
  assert.equal(response.status, 200)
  assert.equal(response.body.printJobId, state.job.id)
  assert.equal(response.body.agentId, state.job.agent_id)
  assert.equal(response.body.currentStart.commandId, state.job.start_command_id)
  for (const id of ['088', '0', '-1', '9223372036854775808', '1e2', '12x']) {
    assert.equal((await request({ id })).status, 400, id)
  }
})

test('HTTP context blocks legacy and mismatched attempts without asserting local printer identity', async () => {
  for (const patch of [
    { start_command_id: null }, { start_agent_id: '8' }, { start_printer_id: '10' },
    { start_printer_id: null }, { start_printer_id_type: 'number', start_printer_id: '9007199254740993', agent_printer_id: '9007199254740993' },
    { agent_id: null }, { agent_status: 'revoked' }, { agent_printer_id: null }
  ]) {
    fixture(patch)
    const response = await request()
    assert.equal(response.status, 200)
    assert.equal(response.body.eligibility.eligible, false, JSON.stringify(patch))
    assert.equal(response.body.safety.localIdentityVerified, false)
  }
})

test('HTTP context accepts exactly readable numeric legacy printer ids', async () => {
  fixture({ start_printer_id_type: 'number', start_printer_id: '9' })
  const response = await request()
  assert.equal(response.status, 200)
  assert.equal(response.body.eligibility.eligible, true)
})

test('HTTP context blocks failed, pending, running, confirmed and already resolved starts', async () => {
  for (const patch of [
    { status: 'completed' }, { start_status: 'failed' }, { start_status: 'pending' }, { start_status: 'running' },
    { start_success: false }, { start_nested_success: false }, { start_confirmation: 'confirmed' }, { start_confirmation: null }
  ]) {
    fixture(patch)
    const response = await request()
    assert.equal(response.status, 200)
    assert.equal(response.body.eligibility.eligible, false, JSON.stringify(patch))
  }
})

test('HTTP context requires online Agent and exact recent capability after credential changes', async () => {
  for (const patch of [
    { agent_status: 'offline' }, { runtime_health: null },
    { runtime_health: { capabilities: { reconcilePrintStart: '1' }, recordedAtMs: 1_797_163_200_000 } },
    { runtime_health: { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: '1797163200000' } },
    { runtime_health: { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: 1_797_163_202_000 } },
    { runtime_health: { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: 1_797_160_200_000 } },
    { credential_changed_at_ms: '1797163200000.001' }, { credential_changed_at_ms: null }
  ]) {
    fixture(patch)
    const response = await request()
    assert.equal(response.status, 200)
    assert.equal(response.body.eligibility.eligible, false, JSON.stringify(patch))
  }
})

test('HTTP context reports only whitelisted reconciliation data and blocks duplicate or unresolved requests', async () => {
  for (const reconciliation_start_command_id of ['12', '11']) {
    fixture({ reconciliation_id: '13', reconciliation_start_command_id, reconciliation_status: 'failed',
      pending_reconciliation: reconciliation_start_command_id === '11',
      result: { accessCode: 'do-not-expose' }, payload: { password: 'do-not-expose' } })
    const response = await request()
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.reconciliation, { commandId: '13', startCommandId: reconciliation_start_command_id, status: 'failed' })
    assert.equal(response.body.eligibility.eligible, false)
    assert.equal(JSON.stringify(response.body).includes('do-not-expose'), false)
  }
})

test('HTTP context distinguishes a finished older attempt from any request already attached to the current attempt', async () => {
  const state = fixture({ reconciliation_id: '13', reconciliation_start_command_id: '11', reconciliation_status: 'completed' })
  assert.equal((await request()).body.eligibility.eligible, true)
  state.job.same_attempt_reconciliation = true
  const response = await request()
  assert.deepEqual(response.body.eligibility.blockers, ['RECONCILIATION_ALREADY_REQUESTED'])
})

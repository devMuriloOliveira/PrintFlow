import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { handleAgentCommandComplete } = await import('../src/routes/agents.js')
const rows = (...items) => ({ rowCount: items.length, rows: items })
const completion = (alreadyResolved = false) => ({ success: true, result: {
  success: true, code: 'PRINT_START_RECONCILED', result: {
    reconciled: true, alreadyResolved, outcome: 'verified_stopped', printJobId: '88',
    startCommandId: '9007199254740993', agentPrinterId: '9'
  }
} })

// Stateful transaction fixture verifies handler effects and rollback; it does
// not establish real PostgreSQL SQL syntax, row locking or RLS behavior.
const fixture = () => {
  const state = {
    command: { id: '14', tenant_id: 'tenant-a', agent_id: '7', command: 'reconcile_print_start', status: 'running',
      requested_by_user_id: '1', payload: { schemaVersion: 1, tenantId: 'tenant-a', agentId: '7',
        agentPrinterId: '9', printJobId: '88', startCommandId: '9007199254740993', outcome: 'verified_stopped',
        reason: 'Impressora parada e fila fisica conferida.', requestedByUserId: '1', requestedAt: '2026-12-11T12:00:00.000Z' } },
    job: { id: '88', tenant_id: 'tenant-a', agent_printer_id: '9', agent_id: '7', status: 'starting', metrics: null },
    start: { id: '9007199254740993', tenant_id: 'tenant-a', agent_id: '7', command: 'start_print', status: 'completed',
      payload: { printJobId: '88', agentPrinterId: '9' }, result: { success: true, result: { startConfirmation: 'unconfirmed' } } },
    audits: [], queries: [], scopes: [], transactionUpdates: 0, stock: 100
  }
  let snapshot
  const execute = async (sql, params = [], transactional = false) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    state.queries.push(q)
    if (q === 'begin') { snapshot = structuredClone({ command: state.command, audits: state.audits }); return rows() }
    if (q === 'commit') { snapshot = undefined; return rows() }
    if (q === 'rollback') { Object.assign(state, snapshot); snapshot = undefined; return rows() }
    if (q.startsWith('select set_config')) { state.scopes.push(params[0]); return rows() }
    if (q.includes('from agents')) return state.authFails ? rows() : rows({ id: '7', tenant_id: 'tenant-a' })
    if (q.startsWith('update agent_commands')) {
      if (q.includes("command <> 'reconcile_print_start'")) return rows()
      if (state.command.status !== 'running' && !(state.command.status === 'failed' && params[5] &&
          JSON.stringify(state.command.result) === params[5])) return rows()
      assert.equal(transactional, true, 'reconciliation must never use the generic nontransactional completion')
      assert.deepEqual(params.slice(2, 5), ['14', '7', 'tenant-a'])
      if (state.updateFails) throw new Error('UPDATE_UNAVAILABLE')
      state.transactionUpdates++
      Object.assign(state.command, { status: params[0], result: JSON.parse(params[1]), completed_at: 'done', lease_expires_at: null })
      return rows(structuredClone(state.command))
    }
    if (q.includes('from print_jobs j')) {
      assert.equal(transactional, true)
      assert.equal(q.includes('for update of j'), true)
      return state.job.tenant_id === params[0] && state.job.id === params[1] &&
        state.job.agent_id === params[2] && state.job.agent_printer_id === params[3] ? rows(state.job) : rows()
    }
    if (q.includes('from agent_commands completed_reconciliation')) return state.otherResolution ? rows({ id: '15' }) : rows()
    if (q.includes('from agent_commands') && q.includes("command = 'start_print'")) {
      assert.equal(transactional, true)
      assert.equal(q.includes('for update'), false, 'do not invert watchdog start-command/job lock order')
      return state.start.tenant_id === params[0] ? rows(state.start) : rows()
    }
    if (q.includes('from agent_commands')) {
      const [id, agentId, tenantId] = params
      if (id !== state.command.id || agentId !== state.command.agent_id || tenantId !== state.command.tenant_id) return rows()
      return rows(structuredClone(state.command))
    }
    if (q.startsWith('insert into operational_audit_events')) {
      assert.equal(transactional, true)
      if (state.auditFails) throw new Error('AUDIT_UNAVAILABLE')
      state.audits.push(params)
      return rows({ id: '1' })
    }
    throw new Error(`Unexpected SQL: ${q}`)
  }
  pool.query = (sql, params) => execute(sql, params)
  pool.connect = async () => ({ query: (sql, params) => execute(sql, params, true), release() {} })
  return state
}
const request = async (body = completion(), credentials = true) => {
  const req = Readable.from([JSON.stringify(body)])
  req.headers = credentials ? { 'x-agent-id': '7', 'x-agent-secret': 'fixture-secret' } : {}
  const res = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
  await handleAgentCommandComplete(req, res, '14')
  return res
}

test('reconciliation completion atomically records result and audit without commercial effects', async () => {
  const state = fixture()
  const untouched = structuredClone({ job: state.job, start: state.start, stock: state.stock })
  const res = await request()
  assert.equal(res.status, 200)
  assert.equal(res.body.command.status, 'completed')
  assert.deepEqual(res.body.command.result, completion().result)
  assert.equal(state.audits.length, 1)
  assert.equal(state.audits[0][1], 'print_job.start_reconciled')
  assert.deepEqual({ job: state.job, start: state.start, stock: state.stock }, untouched)
  assert.ok(state.scopes.every(value => value === 'tenant-a'))
  assert.ok(state.queries.indexOf(state.queries.find(q => q.includes('from print_jobs j'))) <
    state.queries.indexOf(state.queries.find(q => q.includes('for update') && q.includes('from agent_commands'))))
})

test('replay accepts alreadyResolved variation after a lost reply without duplicate audit or update', async () => {
  const state = fixture()
  assert.equal((await request()).status, 200)
  state.job.status = 'completed'
  state.start.id = '9007199254740994'
  const replay = await request(completion(true))
  assert.equal(replay.status, 200)
  assert.deepEqual(replay.body.command.result, completion().result)
  assert.equal(state.transactionUpdates, 1)
  assert.equal(state.audits.length, 1)
})

test('missing credentials, foreign tenant and foreign Agent never complete a reconciliation', async () => {
  let state = fixture()
  assert.equal((await request(completion(), false)).status, 401)
  for (const patch of [{ tenant_id: 'tenant-b' }, { agent_id: '8' }]) {
    state = fixture()
    Object.assign(state.command, patch)
    assert.equal((await request()).status, 404)
    assert.equal(state.command.status, 'running')
  }
})

test('malformed, divergent and false-success results are rejected before mutation', async () => {
  for (const edit of [
    body => { delete body.success }, body => { body.success = 'true' }, body => { body.result.success = false },
    body => { body.result.code = 'OTHER' }, body => { body.result.result.reconciled = false },
    body => { body.result.result.alreadyResolved = 'true' }, body => { body.result.result.outcome = 'completed' },
    body => { body.result.result.printJobId = '89' }, body => { body.result.result.agentPrinterId = '10' },
    body => { body.result.result.startCommandId = '9007199254740992' }
  ]) {
    const state = fixture()
    const body = completion()
    edit(body)
    assert.equal((await request(body)).status, 409)
    assert.equal(state.command.status, 'running')
    assert.equal(state.audits.length, 0)
  }
})

test('identity, latest attempt and eligible uncertain start are checked transactionally', async () => {
  for (const edit of [
    state => { state.command.payload.tenantId = 'tenant-b' }, state => { state.command.payload.agentId = '8' },
    state => { state.command.payload.printJobId = '088' }, state => { state.command.payload.startCommandId = 9007199254740992 },
    state => { state.command.payload.requestedByUserId = '2' }, state => { state.command.payload.schemaVersion = 2 },
    state => { state.command.payload.requestedAt = 'not-a-date' }, state => { state.command.payload.reason = 'x' },
    state => { state.start.id = '9007199254740994' }, state => { state.start.agent_id = '8' },
    state => { state.start.payload.agentPrinterId = '10' }, state => { state.start.payload.printJobId = '89' },
    state => { state.start.status = 'failed' }, state => { state.start.result.result.startConfirmation = 'confirmed' },
    state => { state.job.status = 'printing' }
  ]) {
    const state = fixture()
    edit(state)
    assert.equal((await request()).status, 409)
    assert.equal(state.command.status, 'running')
    assert.equal(state.audits.length, 0)
  }
  for (const patch of [{ tenant_id: 'tenant-b' }, { agent_id: '8' }, { agent_printer_id: '10' }]) {
    const state = fixture()
    Object.assign(state.job, patch)
    assert.equal((await request()).status, 404)
    assert.equal(state.command.status, 'running')
  }
})

test('audit and command write failures roll back with a retryable running command', async () => {
  for (const failure of ['auditFails', 'updateFails']) {
    const state = fixture()
    state[failure] = true
    await assert.rejects(request(), /UNAVAILABLE/)
    assert.equal(state.command.status, 'running')
    assert.equal(state.command.result, undefined)
    assert.equal(state.audits.length, 0)
    state[failure] = false
    assert.equal((await request()).status, 200)
    assert.equal(state.audits.length, 1)
  }
})

test('failed reconciliation records a terminal failure with atomic audit, preserving the start', async () => {
  const state = fixture()
  const start = structuredClone(state.start)
  const failure = { success: false, result: { success: false, error: 'Monitor ainda ativo.' } }
  assert.equal((await request(failure)).status, 200)
  assert.equal(state.command.status, 'failed')
  assert.equal(state.audits[0][1], 'agent.command.failed')
  assert.deepEqual(state.start, start)
  assert.equal((await request(failure)).status, 200)
  assert.equal(state.audits.length, 1)
  assert.equal((await request()).status, 409)
})

const expireLease = state => Object.assign(state.command, { status: 'failed', result: {
  success: false, error: 'O Agent nao concluiu o comando dentro do tempo esperado.',
  code: 'RECONCILIATION_LEASE_EXPIRED', reconciliationCommandId: state.command.id
} })

test('late completion replaces only the exact server lease timeout and remains idempotent', async () => {
  const state = fixture()
  state.auditFails = true
  await assert.rejects(request(), /AUDIT_UNAVAILABLE/)
  expireLease(state)
  state.auditFails = false
  assert.equal((await request(completion(true))).status, 200)
  assert.equal(state.command.status, 'completed')
  assert.equal(state.audits.length, 1)
  assert.equal((await request()).status, 200)
  assert.equal(state.audits.length, 1)
  assert.equal(state.job.status, 'starting')
})

test('late completion rejects altered timeout, superseded start and another completed resolution', async () => {
  for (const edit of [
    state => { state.command.result.error = 'Different failure' },
    state => { state.command.result.reconciliationCommandId = '13' },
    state => { state.command.result.extra = true },
    state => { state.start.id = '9007199254740994' },
    state => { state.otherResolution = true }
  ]) {
    const state = fixture()
    expireLease(state)
    edit(state)
    const before = structuredClone(state.command)
    assert.equal((await request()).status, 409)
    assert.deepEqual(state.command, before)
    assert.equal(state.audits.length, 0)
  }
})

test('UUID requester identities remain supported and Agents cannot mint a server timeout', async () => {
  const state = fixture()
  state.command.payload.requestedByUserId = state.command.requested_by_user_id = 'b67e643e-a3ce-48cb-a2d0-254dd7799e3a'
  const timeout = { success: false, result: { success: false, error: 'O Agent nao concluiu o comando dentro do tempo esperado.',
    code: 'RECONCILIATION_LEASE_EXPIRED', reconciliationCommandId: '14' } }
  assert.equal((await request(timeout)).status, 409)
  assert.equal(state.command.status, 'running')
  assert.equal((await request()).status, 200)
})

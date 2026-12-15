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

const request = async (credentials = true, success = true) => {
  const req = Readable.from([JSON.stringify({ success, result: { success } })])
  req.headers = credentials ? { 'x-agent-id': '7', 'x-agent-secret': 'fixture-secret' } : {}
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(body) }
  }
  await handleAgentCommandComplete(req, res, '12')
  return res
}

// Exercises the completion handler, tenant transactions and emitted predicates.
// This stateful double does not establish PostgreSQL syntax, row locks or RLS.
const fixture = (commandType, startStatus = 'completed') => {
  const state = {
    command: { id: '12', agent_id: '7', tenant_id: 'tenant-a', command: commandType, status: 'running', payload: { agentPrinterId: '9' } },
    start: { status: startStatus, result: { result: { startConfirmation: 'unconfirmed' } } },
    jobs: ['starting', 'printing', 'paused', 'queued', 'completed', 'failed', 'cancelled'].map((status, index) => ({
      id: String(88 + index), tenant_id: 'tenant-a', agent_printer_id: '9', status,
      cancelled_at: null, updated_at: 'before', started_at: null, notes: 'original', material_reservation: 'active'
    })),
    audits: [], notifications: [], scopes: [], jobUpdates: 0
  }
  state.jobs.push(
    { id: '100', tenant_id: 'tenant-b', agent_printer_id: '9', status: 'printing' },
    { id: '101', tenant_id: 'tenant-a', agent_printer_id: '10', status: 'printing' }
  )
  const execute = async (sql, params = []) => {
    const query = sql.replace(/\s+/g, ' ').trim()
    if (/^(begin|commit|rollback|select set_config)/i.test(query)) {
      if (query.includes('set_config')) state.scopes.push(params[0])
      return rows()
    }
    if (query.includes('from agents')) return rows({ id: '7', tenant_id: 'tenant-a' })
    if (query.startsWith('update agent_commands')) {
      if (state.command.status !== 'running') return rows()
      Object.assign(state.command, { status: params[0], result: JSON.parse(params[1]), completed_at: 'done' })
      return rows(state.command)
    }
    if (query.includes('from agent_commands')) return rows(state.command)
    if (query.startsWith('update agent_printers')) return rows({ id: '9', connection_key: 'fixture-printer' })
    if (query.startsWith('update print_jobs')) {
      state.jobUpdates++
      const statuses = [...query.match(/and status in \(([^)]+)\)/)[1].matchAll(/'([^']+)'/g)].map(match => match[1])
      const matches = state.jobs.filter(job => job.tenant_id === params[0] && job.agent_printer_id === params[1] && statuses.includes(job.status))
      for (const job of matches) {
        job.status = params[2]
        if (params[2] === 'cancelled') job.cancelled_at = 'now'
        job.updated_at = 'now'
      }
      return rows(...matches)
    }
    if (query.startsWith('insert into operational_audit_events')) { state.audits.push(params); return rows({ id: 1 }) }
    if (query.startsWith('insert into operational_notifications')) { state.notifications.push(params); return rows({ id: 1 }) }
    throw new Error(`Unexpected SQL: ${query}`)
  }
  pool.query = execute
  pool.connect = async () => ({ query: execute, release() {} })
  return state
}

for (const [commandType, nextStatus] of [['printer_pause', 'paused'], ['printer_resume', 'printing'], ['printer_cancel', 'cancelled']]) {
  for (const startStatus of ['pending', 'running', 'completed', 'failed']) {
    test(`${commandType} completion preserves unresolved starting job with ${startStatus} start, including replay`, async () => {
      const state = fixture(commandType, startStatus)
      const starting = { ...state.jobs[0] }
      const historicalStart = structuredClone(state.start)
      const untouched = structuredClone(state.jobs.slice(3))
      const response = await request()
      assert.equal(response.status, 200)
      assert.equal(response.body.command.status, 'completed')
      assert.deepEqual(state.jobs[0], starting, 'printer control is not evidence identifying the starting job')
      assert.deepEqual(state.start, historicalStart)
      assert.deepEqual(state.jobs.slice(3), untouched)
      assert.equal(state.jobs[1].status, nextStatus)
      assert.equal(state.jobs[2].status, nextStatus)
      assert.equal(state.audits.length, 1)
      assert.equal(state.notifications.length, 0)
      assert.ok(state.scopes.every(tenant => tenant === 'tenant-a'))
      const after = structuredClone(state.jobs)
      assert.equal((await request()).status, 200)
      assert.deepEqual(state.jobs, after)
      assert.equal(state.jobUpdates, 1)
      assert.equal(state.audits.length, 1)
    })
  }
}

test('missing Agent credentials and failed controls preserve every print job', async () => {
  const state = fixture('printer_cancel')
  const before = structuredClone(state.jobs)
  assert.equal((await request(false)).status, 401)
  assert.equal(state.command.status, 'running')
  assert.deepEqual(state.jobs, before)
  assert.equal((await request(true, false)).status, 200)
  assert.equal(state.command.status, 'failed')
  assert.deepEqual(state.jobs, before)
  assert.equal(state.jobUpdates, 0)
  assert.equal(state.notifications[0][2], 'agent.command_failed')
})

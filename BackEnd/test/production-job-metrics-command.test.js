import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeAgentMetrics, recordProductionJobMetrics } from '../src/services/productionJobMetrics.js'

const rows = (...values) => ({ rowCount: values.length, rows: values })
const commandId = '9007199254740993'
const payload = (overrides = {}) => ({ commandId, idempotencyKey: 'metrics-88', status: 'completed', actualPrintSeconds: 120, actualFilamentGrams: 4, ...overrides })
const legacyPayload = (overrides = {}) => {
  const body = payload({ idempotencyKey: `agent-${commandId}-completion`, ...overrides })
  delete body.commandId
  return body
}
const fixture = () => {
  const state = {
    job: { id: '88', tenant_id: 'tenant-a', status: 'starting', agent_printer_id: '9', agent_id: '7' },
    commands: [{ id: commandId, tenant_id: 'tenant-a', agent_id: '7', command: 'start_print', status: 'running', started_at: 'now', payload: { printJobId: '88', agentPrinterId: '9' } }],
    attempts: [], updates: 0, outputs: 0
  }
  const client = { async query(sql, params = []) {
    if (sql.includes('from print_jobs j')) return state.job.tenant_id === params[0] && state.job.id === String(params[1]) && state.job.agent_id === String(params[2]) ? rows({ ...state.job }) : rows()
    if (sql.includes('from agent_commands')) {
      const matches = state.commands.filter(command => command.tenant_id === params[0] && String(command.payload.printJobId ?? command.payload.job?.id) === String(params[1]) && command.command === 'start_print')
      return rows(...matches.sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).slice(0, 1))
    }
    if (sql.includes('from print_job_attempts')) {
      return rows(...state.attempts.filter(attempt => attempt.tenant_id === params[0] && (
        attempt.idempotency_key === params[1] ||
        String(attempt.print_job_id) === String(params[2]) && (attempt.attempt_no === params[3] || params[4] != null && attempt.agent_command_id === params[4])
      )))
    }
    if (sql.includes('insert into print_job_attempts')) {
      const attempt = { id: String(state.attempts.length + 1), tenant_id: params[0], print_job_id: String(params[1]), attempt_no: params[2], idempotency_key: params[3], status: params[4], result: JSON.parse(params[5]), agent_command_id: params[6] ?? null }
      // Model both database uniqueness constraints rather than allowing impossible replays.
      if (state.attempts.some(row => row.tenant_id === attempt.tenant_id && (row.idempotency_key === attempt.idempotency_key || row.print_job_id === attempt.print_job_id && row.attempt_no === attempt.attempt_no))) {
        if (sql.includes('on conflict do nothing')) return rows()
        throw Object.assign(new Error('duplicate key'), { code: '23505' })
      }
      state.attempts.push(attempt)
      return rows(attempt)
    }
    if (sql.includes('update print_jobs')) { state.updates++; state.job.status = params[2]; return rows() }
    if (sql.includes('select id, quantity from print_jobs')) return rows({ id: '88', quantity: 1 })
    if (sql.includes('insert into production_outputs')) { state.outputs++; return rows({ id: 1 }) }
    if (sql.includes('select id, order_id, fulfillment_plan_id')) return rows({ id: '88', order_id: null })
    throw new Error(`Unexpected SQL: ${sql}`)
  } }
  const record = (body = payload()) => recordProductionJobMetrics({ client, tenantId: 'tenant-a', agentId: '7', printJobId: '88', payload: body, applyEffects: false })
  return { state, record }
}

test('commandId accepts positive PostgreSQL bigint strings without rounding', () => {
  assert.equal(normalizeAgentMetrics(payload()).commandId, commandId)
  assert.equal(normalizeAgentMetrics(payload({ commandId: '9223372036854775807' })).commandId, '9223372036854775807')
  for (const commandId of ['', '0', '-1', '1.5', '1e3', '01', '9223372036854775808', null, 12, {}, true]) {
    assert.throws(() => normalizeAgentMetrics(payload({ commandId })), /commandId/)
  }
  assert.equal(Object.hasOwn(normalizeAgentMetrics({}), 'commandId'), false, 'Absent field keeps legacy normalization contract')
})

test('current delivered start command is persisted exactly and effects execute once', async () => {
  const { state, record } = fixture()
  const first = await record()
  assert.equal(first.idempotent, false)
  assert.equal(first.attempt.agent_command_id, commandId)
  assert.equal(state.job.status, 'completed')
  const replay = await record()
  assert.equal(replay.idempotent, true)
  assert.equal(state.attempts.length, 1)
  assert.equal(state.updates, 1)
  assert.equal(state.outputs, 1)
})

test('command lookup rejects stale, pending and mismatched identities before effects', async () => {
  for (const configure of [
    state => { state.commands = [] },
    state => { state.commands[0].status = 'pending'; state.commands[0].started_at = null },
    state => { state.commands[0].status = 'failed'; state.commands[0].started_at = null },
    state => { state.commands[0].agent_id = '8' },
    state => { state.commands[0].payload.agentPrinterId = '10' },
    state => { state.commands[0].tenant_id = 'tenant-b' },
    state => { state.commands[0].payload.printJobId = '89' },
    state => { state.commands[0].command = 'printer_status' },
    state => { state.commands.push({ ...state.commands[0], id: '9007199254740994', agent_id: '8' }) }
  ]) {
    for (const body of [payload(), legacyPayload()]) {
      const { state, record } = fixture()
      configure(state)
      await assert.rejects(record(body), error => error.statusCode === 409)
      assert.equal(state.attempts.length, 0)
      assert.equal(state.updates, 0)
      assert.equal(state.outputs, 0)
    }
  }
})

test('failed delivered start remains correlatable after timeout and nested job identity is supported', async () => {
  const { state, record } = fixture()
  state.commands[0].status = 'failed'
  state.commands[0].payload = { job: { id: '88' }, agentPrinterId: '9' }
  assert.equal((await record()).attempt.agent_command_id, commandId)
})

test('identical persisted replay stays read-only after supersession, including another key', async () => {
  const { state, record } = fixture()
  await record()
  state.commands.push({ ...state.commands[0], id: '9007199254740994', status: 'pending' })
  assert.equal((await record()).idempotent, true)
  assert.equal((await record(payload({ idempotencyKey: 'another-key' }))).idempotent, true)
  assert.equal(state.attempts.length, 1)
  assert.equal(state.updates, 1)
  assert.equal(state.outputs, 1)
})

test('persisted key or attempt rejects divergent command, status, measurements or legacy association', async () => {
  const { state, record } = fixture()
  await record()
  for (const change of [
    { commandId: '9007199254740994' }, { status: 'failed' }, { actualPrintSeconds: 121 },
    { actualFilamentGrams: 5 }, { actualFilamentMillimeters: 10 }, { attemptNo: 2 },
    { idempotencyKey: 'other-key', commandId: '9007199254740994' },
    { idempotencyKey: 'other-key', actualFilamentGrams: 5 }
  ]) await assert.rejects(record(payload(change)), error => error.statusCode === 409)
  const legacy = payload()
  delete legacy.commandId
  await assert.rejects(record(legacy), error => error.statusCode === 409)
  assert.equal(state.updates, 1)
  assert.equal(state.attempts.length, 1)
})

test('legacy completion key resolves a verified bigint and shares read-only replay with explicit metrics', async () => {
  const { state, record } = fixture()
  const legacy = legacyPayload()
  assert.equal((await record(legacy)).attempt.agent_command_id, commandId)
  state.commands.push({ ...state.commands[0], id: '9007199254740994' })
  assert.equal((await record(legacy)).idempotent, true)
  assert.equal((await record(payload())).idempotent, true)
  assert.equal(state.attempts.length, 1)
  assert.equal(state.updates, 1)
  assert.equal(state.outputs, 1)
})

test('legacy derivation requires the exact unmodified old Agent completion key', async () => {
  for (const idempotencyKey of [
    'metrics-88', ` agent-${commandId}-completion`, `agent-${commandId}-completion `,
    'agent-0-completion', 'agent-01-completion', 'agent--1-completion',
    'agent-9223372036854775808-completion', 'agent-99999999999999999999-completion',
    `agent-${commandId}-completion-extra`, `agent-${commandId}-completion${'x'.repeat(170)}`,
    `AGENT-${commandId}-completion`, `agent-${commandId}-completion\n`
  ]) {
    const { state, record } = fixture()
    await assert.rejects(record(legacyPayload({ idempotencyKey })), error => error.statusCode === 409, idempotencyKey)
    assert.equal(state.attempts.length, 0)
    assert.equal(state.updates, 0)
    assert.equal(state.outputs, 0)
  }
  const { state, record } = fixture()
  state.commands[0].id = '9223372036854775807'
  const accepted = await record(legacyPayload({ idempotencyKey: 'agent-9223372036854775807-completion' }))
  assert.equal(accepted.attempt.agent_command_id, '9223372036854775807')
})

test('persisted unlinked legacy replay stays read-only without retroactive command attribution', async () => {
  for (const idempotencyKey of ['old-custom-key', `agent-${commandId}-completion`]) {
    const { state, record } = fixture()
    state.job.status = 'completed'
    state.commands = []
    state.attempts.push({
      id: '1', tenant_id: 'tenant-a', print_job_id: '88', agent_command_id: null,
      attempt_no: 1, idempotency_key: idempotencyKey, status: 'completed',
      result: { actualPrintSeconds: 120, actualFilamentGrams: 4, actualFilamentMillimeters: null }
    })
    assert.equal((await record(legacyPayload({ idempotencyKey }))).idempotent, true)
    await assert.rejects(record(payload({ idempotencyKey })), error => error.statusCode === 409)
    await assert.rejects(record(legacyPayload({ idempotencyKey: 'agent-42-completion' })), error => error.statusCode === 409)
    assert.equal(state.attempts[0].agent_command_id, null)
    assert.equal(state.attempts.length, 1)
    assert.equal(state.updates, 0)
    assert.equal(state.outputs, 0)
  }
})

test('new metrics reject contradictory identities and overlong keys before any persistence', async () => {
  for (const body of [
    payload({ idempotencyKey: 'agent-42-completion' }),
    payload({ idempotencyKey: 'x'.repeat(161) }),
    payload({ idempotencyKey: `${'x'.repeat(160)}-different` })
  ]) {
    const { state, record } = fixture()
    await assert.rejects(record(body), error => error.statusCode === 409)
    assert.equal(state.attempts.length, 0)
    assert.equal(state.updates, 0)
  }
  const { record } = fixture()
  assert.equal((await record(payload({ idempotencyKey: 'x'.repeat(160) }))).idempotent, false)
})

test('terminal jobs reject all new metrics while persisted replays remain available', async () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    for (const body of [payload({ attemptNo: 2 }), legacyPayload({ attemptNo: 2 })]) {
      const { state, record } = fixture()
      state.job.status = status
      await assert.rejects(record(body), error => error.statusCode === 409)
      assert.equal(state.attempts.length, 0)
      assert.equal(state.updates, 0)
      assert.equal(state.outputs, 0)
    }
    const { state, record } = fixture()
    await record()
    state.job.status = status
    assert.equal((await record()).idempotent, true)
    assert.equal(state.updates, 1)
  }
})

test('queued and starting jobs with a delivered current command accept legacy completion', async () => {
  for (const status of ['queued', 'starting']) {
    const { state, record } = fixture()
    state.job.status = status
    assert.equal((await record(legacyPayload())).attempt.agent_command_id, commandId)
    assert.equal(state.job.status, 'completed')
    assert.equal(state.outputs, 1)
  }
})

test('unverified commandless first metrics cannot fall back to an unlinked attempt', async () => {
  const { state, record } = fixture()
  state.commands = []
  await assert.rejects(record(legacyPayload()), error => error.statusCode === 409)
  assert.equal(state.attempts.length, 0)
  assert.equal(state.updates, 0)
})

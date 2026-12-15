import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const enabled = process.env.FILA_METRICS_COMMAND_TEST_PORT === '55462'
if (enabled) {
  process.env.DATABASE_URL = 'postgres://metrics_command_test@127.0.0.1:55462/postgres'
  process.env.DB_SSL = 'false'
  process.env.AUTH_SECRET = 'a'.repeat(32)
  process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
  process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
}

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const settled = promise => promise.then(value => ({ value }), error => ({ error }))

test('command-linked metrics preserve bigint, RLS and idempotence under PostgreSQL races', {
  skip: enabled ? false : 'Requer PostgreSQL descartavel dedicado na porta local 55462.', timeout: 30_000
}, async t => {
  const { pool, withTenant } = await import('../src/db/pool.js')
  const { recordProductionJobMetrics } = await import('../src/services/productionJobMetrics.js')
  const admin = await pool.connect()
  const rawConnect = pool.connect.bind(pool)
  const schema = `metrics_command_${process.pid}_${Date.now()}`
  const role = `${schema}_app`
  let created = false
  let afterQuery = async () => {}
  const id = '9007199254740993'
  const payload = (overrides = {}) => ({ commandId: id, idempotencyKey: 'metrics-88', status: 'completed', actualPrintSeconds: 120, actualFilamentGrams: 4, ...overrides })
  const legacyPayload = (overrides = {}) => {
    const body = payload({ idempotencyKey: `agent-${id}-completion`, ...overrides })
    delete body.commandId
    return body
  }
  const record = (body = payload(), jobId = '88', tenantId = 'tenant-a') => withTenant(tenantId, client => recordProductionJobMetrics({ client, tenantId, agentId: '7', printJobId: jobId, payload: body, applyEffects: false }))
  const observeBlocked = async (operation, pid) => {
    let done = false
    operation.then(() => { done = true })
    for (let attempt = 0; attempt < 200; attempt++) {
      const row = (await admin.query('select cardinality(pg_blocking_pids($1)) > 0 as blocked', [pid])).rows[0]
      if (row.blocked) return
      assert.equal(done, false, 'Writer completed before a PostgreSQL lock was observed')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('No PostgreSQL writer lock observed')
  }

  try {
    const identity = (await admin.query('select inet_server_addr()::text as address, inet_server_port() as port, current_database() as database, current_user as role')).rows[0]
    assert.deepEqual(identity, { address: '127.0.0.1/32', port: 55462, database: 'postgres', role: 'metrics_command_test' })
    const expected = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp-metrics-command-pg-20261210')
    assert.equal(path.resolve((await admin.query('show data_directory')).rows[0].data_directory).toLowerCase(), expected.toLowerCase())
    await admin.query(`create schema ${schema}; create role ${role} nologin nosuperuser nobypassrls`)
    created = true
    await admin.query(`set search_path to ${schema};
      create table agent_printers (id bigint primary key, tenant_id text not null, agent_id bigint not null);
      create table agent_commands (id bigint primary key, tenant_id text not null, agent_id bigint not null, command text not null, payload jsonb not null, status text not null, started_at timestamptz);
      create table print_jobs (
        id bigint primary key, tenant_id text not null, agent_printer_id bigint references agent_printers(id), status text not null,
        quantity integer default 1, order_id bigint, fulfillment_plan_id bigint,
        actual_print_seconds numeric, actual_filament_grams numeric, actual_filament_millimeters numeric, metrics_source text,
        metrics_recorded_at timestamptz, completed_at timestamptz, cancelled_at timestamptz, updated_at timestamptz
      );
      create table print_job_attempts (
        id bigserial primary key, tenant_id text not null, print_job_id bigint not null references print_jobs(id),
        agent_command_id bigint references agent_commands(id), attempt_no integer not null, idempotency_key text not null,
        status text not null, result jsonb not null, completed_at timestamptz, updated_at timestamptz,
        unique(tenant_id, print_job_id, attempt_no), unique(tenant_id, idempotency_key)
      );
      create table production_outputs (
        id bigserial primary key, tenant_id text not null, print_job_id bigint not null, expected_quantity integer,
        approved_quantity integer default 0, rejected_quantity integer default 0, status text default 'pending_quality',
        updated_at timestamptz, unique(tenant_id, print_job_id)
      );
      grant usage on schema ${schema} to ${role};
      grant select, insert, update, delete on all tables in schema ${schema} to ${role};
      grant usage, select on all sequences in schema ${schema} to ${role}`)
    for (const table of ['agent_printers', 'agent_commands', 'print_jobs', 'print_job_attempts', 'production_outputs']) {
      await admin.query(`alter table ${schema}.${table} enable row level security;
        alter table ${schema}.${table} force row level security;
        create policy tenant_scope on ${schema}.${table}
        using (tenant_id = current_setting('app.tenant_id', true))
        with check (tenant_id = current_setting('app.tenant_id', true))`)
    }
    pool.connect = async () => {
      const client = await rawConnect()
      await client.query(`set role ${role}; set search_path to ${schema}; set statement_timeout to '5s'`)
      assert.deepEqual((await client.query('select rolsuper, rolbypassrls from pg_roles where rolname = current_user')).rows[0], { rolsuper: false, rolbypassrls: false })
      return { async query(sql, params) {
        const result = await client.query(sql, params)
        await afterQuery(sql, params, result, client.processID)
        return result
      }, release() { client.release() } }
    }
    const reset = async () => {
      afterQuery = async () => {}
      await admin.query(`truncate production_outputs, print_job_attempts, print_jobs, agent_printers, agent_commands;
        insert into agent_printers values (9, 'tenant-a', 7), (10, 'tenant-a', 7), (11, 'tenant-b', 8);
        insert into print_jobs (id, tenant_id, agent_printer_id, status) values (88, 'tenant-a', 9, 'starting'), (89, 'tenant-a', 10, 'starting'), (90, 'tenant-b', 11, 'starting');
        insert into agent_commands values
          (${id}, 'tenant-a', 7, 'start_print', '{"printJobId":"88","agentPrinterId":"9"}', 'running', now()),
          (9007199254740995, 'tenant-a', 7, 'start_print', '{"printJobId":"89","agentPrinterId":"10"}', 'running', now())`)
    }
    const pauseInsert = () => {
      const reached = deferred()
      const release = deferred()
      const second = deferred()
      let paused = false
      afterQuery = async (sql, params, result, pid) => {
        if (sql.includes('from print_jobs j') && paused) second.resolve(pid)
        if (sql.includes('insert into print_job_attempts') && !paused) {
          paused = true
          reached.resolve()
          await release.promise
        }
        if (sql === 'begin' && paused) second.resolve(pid)
      }
      return { reached: reached.promise, release: release.resolve, second: second.promise }
    }

    await t.test('RLS hides foreign rows without tenant predicates and rejects cross-tenant writes', async () => {
      await reset()
      const visible = await withTenant('tenant-a', client => client.query('select id from print_jobs order by id'))
      assert.deepEqual(visible.rows.map(row => row.id), ['88', '89'])
      await assert.rejects(withTenant('tenant-a', client => client.query(`insert into agent_commands values
        (9007199254740996, 'tenant-b', 8, 'start_print', '{}', 'running', now())`)), error => error.code === '42501')
      assert.equal(Number((await admin.query('select count(*) from agent_commands')).rows[0].count), 2)
    })

    await t.test('long IDs persist exactly and tenant/Agent mismatches have no effects', async () => {
      await reset()
      assert.equal(await record(payload(), '88', 'tenant-b'), null)
      await admin.query(`insert into agent_commands values (9007199254740994, 'tenant-a', 8, 'start_print', '{"printJobId":"88","agentPrinterId":"9"}', 'running', now())`)
      await assert.rejects(record(), error => error.statusCode === 409)
      assert.equal(Number((await admin.query('select count(*) from print_job_attempts')).rows[0].count), 0)
      await admin.query('delete from agent_commands where id = 9007199254740994')
      const first = await record()
      assert.equal(first.attempt.agent_command_id, id)
      await admin.query(`insert into agent_commands values (9007199254740994, 'tenant-a', 7, 'start_print', '{"printJobId":"88","agentPrinterId":"9"}', 'pending', null)`)
      assert.equal((await record(payload({ idempotencyKey: 'another-key' }))).idempotent, true)
      await assert.rejects(record(payload({ actualFilamentGrams: 5 })), error => error.statusCode === 409)
      assert.equal(Number((await admin.query('select count(*) from production_outputs')).rows[0].count), 1)
    })

    await t.test('legacy current command is required and persists exactly for a queued job', async () => {
      await reset()
      await assert.rejects(record(legacyPayload({ idempotencyKey: 'unverified-key' })), error => error.statusCode === 409)
      await assert.rejects(record(legacyPayload({ idempotencyKey: 'agent-9007199254740992-completion' })), error => error.statusCode === 409)
      await admin.query(`update agent_commands set status = 'pending', started_at = null where id = ${id}`)
      await assert.rejects(record(legacyPayload()), error => error.statusCode === 409)
      assert.equal(Number((await admin.query('select count(*) from print_job_attempts')).rows[0].count), 0)
      await admin.query(`update agent_commands set status = 'running', started_at = now() where id = ${id}; update print_jobs set status = 'queued' where id = 88`)
      const first = await record(legacyPayload())
      assert.equal(first.attempt.agent_command_id, id)
      await admin.query(`insert into agent_commands values (9007199254740994, 'tenant-a', 7, 'start_print', '{"printJobId":"88","agentPrinterId":"9"}', 'pending', null)`)
      assert.equal((await record(legacyPayload())).idempotent, true)
      assert.equal((await record()).idempotent, true)
      assert.equal(Number((await admin.query('select count(*) from print_job_attempts')).rows[0].count), 1)
      assert.equal(Number((await admin.query('select count(*) from production_outputs')).rows[0].count), 1)
    })

    await t.test('historical null-command replay is read-only after supersession and cannot claim a command', async () => {
      await reset()
      await admin.query(`insert into print_job_attempts (tenant_id, print_job_id, agent_command_id, attempt_no, idempotency_key, status, result)
        values ('tenant-a', 88, null, 1, 'agent-${id}-completion', 'completed', '{"actualPrintSeconds":120,"actualFilamentGrams":4,"actualFilamentMillimeters":null}');
        update print_jobs set status = 'completed', actual_print_seconds = 33 where id = 88;
        insert into agent_commands values (9007199254740994, 'tenant-a', 7, 'start_print', '{"printJobId":"88","agentPrinterId":"9"}', 'pending', null)`)
      assert.equal((await record(legacyPayload())).idempotent, true)
      await assert.rejects(record(payload({ idempotencyKey: `agent-${id}-completion` })), error => error.statusCode === 409)
      await assert.rejects(record(legacyPayload({ idempotencyKey: 'agent-9007199254740994-completion' })), error => error.statusCode === 409)
      assert.equal((await admin.query('select agent_command_id from print_job_attempts')).rows[0].agent_command_id, null)
      assert.equal(Number((await admin.query('select actual_print_seconds from print_jobs where id = 88')).rows[0].actual_print_seconds), 33)
      assert.equal(Number((await admin.query('select count(*) from production_outputs')).rows[0].count), 0)
    })

    await t.test('terminal jobs reject new explicit and legacy metrics without changing recorded measurements', async () => {
      for (const status of ['completed', 'failed', 'cancelled']) {
        await reset()
        await admin.query(`update print_jobs set status = $1, actual_print_seconds = 33, actual_filament_grams = 2 where id = 88`, [status])
        const before = (await admin.query('select * from print_jobs where id = 88')).rows[0]
        await assert.rejects(record(payload({ attemptNo: 2 })), error => error.statusCode === 409)
        await assert.rejects(record(legacyPayload({ attemptNo: 2 })), error => error.statusCode === 409)
        assert.deepEqual((await admin.query('select * from print_jobs where id = 88')).rows[0], before)
        assert.equal(Number((await admin.query('select count(*) from print_job_attempts')).rows[0].count), 0)
        assert.equal(Number((await admin.query('select count(*) from production_outputs')).rows[0].count), 0)
      }
    })

    await t.test('same job concurrent explicit and legacy completion serializes and replays once', async () => {
      await reset()
      const pause = pauseInsert()
      const first = settled(record())
      await pause.reached
      const second = settled(record(legacyPayload()))
      try { await observeBlocked(second, await pause.second) } finally { pause.release() }
      const results = await Promise.all([first, second])
      assert.equal(results[0].error, undefined)
      assert.equal(results[1].error, undefined)
      assert.equal(results[1].value.idempotent, true)
      assert.equal(Number((await admin.query('select count(*) from print_job_attempts')).rows[0].count), 1)
      assert.equal(Number((await admin.query('select count(*) from production_outputs')).rows[0].count), 1)
    })

    await t.test('cross-job key collision returns 409 without a PostgreSQL unique violation', async () => {
      await reset()
      const pause = pauseInsert()
      const first = settled(record())
      await pause.reached
      const second = settled(record(payload({ commandId: '9007199254740995' }), '89'))
      try { await observeBlocked(second, await pause.second) } finally { pause.release() }
      const results = await Promise.all([first, second])
      assert.equal(results[0].error, undefined)
      assert.equal(results[1].error?.statusCode, 409)
      assert.notEqual(results[1].error?.code, '23505')
      assert.equal((await admin.query('select status from print_jobs where id = 89')).rows[0].status, 'starting')
      assert.equal(Number((await admin.query('select count(*) from print_job_attempts')).rows[0].count), 1)
    })

    await t.test('job lock waits for start creation before resolving the latest command', async () => {
      await reset()
      const creator = await rawConnect()
      const reached = deferred()
      let operation
      try {
        await creator.query(`set role ${role}; set search_path to ${schema}; begin;
          select set_config('app.tenant_id', 'tenant-a', true);
          update print_jobs set status = 'starting' where id = 88;
          insert into agent_commands values (9007199254740994, 'tenant-a', 7, 'start_print', '{"printJobId":"88","agentPrinterId":"9"}', 'running', now())`)
        afterQuery = async (sql, params, result, pid) => { if (sql === 'begin') reached.resolve(pid) }
        operation = settled(record(legacyPayload()))
        await observeBlocked(operation, await reached.promise)
      } finally { await creator.query('commit'); creator.release() }
      assert.equal((await operation).error?.statusCode, 409)
      assert.equal(Number((await admin.query('select count(*) from print_job_attempts')).rows[0].count), 0)
    })
  } finally {
    afterQuery = async () => {}
    pool.connect = rawConnect
    if (created) await admin.query(`drop schema ${schema} cascade; drop role ${role}`)
    admin.release()
    await pool.end()
  }
})

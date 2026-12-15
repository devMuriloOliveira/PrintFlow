import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const enabled = process.env.FILA_RECONCILIATION_TEST_PORT === '55462'
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const settle = promise => promise.then(value => ({ value }), error => ({ error }))

test('reconciliation completion preserves PostgreSQL transactions, RLS and concurrent replay', {
  skip: enabled ? false : 'Requer cluster descartavel dedicado verificado em 127.0.0.1:55462.', timeout: 60_000
}, async t => {
  const options = { host: '127.0.0.1', port: 55462, user: 'metrics_command_test', database: 'postgres', connectionTimeoutMillis: 3000 }
  const admin = new pg.Client(options)
  await admin.connect()
  const schema = `reconciliation_${process.pid}_${Date.now()}`
  const role = `${schema}_app`
  let created = false
  let pool
  let rawConnect
  let rawQuery
  let afterQuery = async () => {}
  try {
    // Guard all DDL before loading the application pool. No app migration runs.
    const identity = (await admin.query(`select inet_server_addr()::text as address, inet_server_port() as port,
      current_database() as database, current_user as role, current_setting('data_directory') as directory`)).rows[0]
    assert.deepEqual({ ...identity, directory: undefined }, { address: '127.0.0.1/32', port: 55462,
      database: 'postgres', role: 'metrics_command_test', directory: undefined })
    const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp-metrics-command-pg-20261210')
    assert.equal(path.resolve(identity.directory).toLowerCase(), directory.toLowerCase())
    process.env.DATABASE_URL = 'postgres://metrics_command_test@127.0.0.1:55462/postgres'
    process.env.DB_SSL = 'false'
    process.env.AUTH_SECRET = 'a'.repeat(32)
    process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
    process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
    process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
    const db = await import('../src/db/pool.js')
    pool = db.pool
    rawConnect = pool.connect.bind(pool)
    rawQuery = pool.query.bind(pool)
    const { handleAgentCommandComplete, handleAgentCommandsPending } = await import('../src/routes/agents.js')

    await admin.query(`create schema ${schema}; create role ${role} nologin nosuperuser nobypassrls`)
    created = true
    await admin.query(`set search_path to ${schema};
      create table agents (id bigint primary key, tenant_id text not null, status text not null,
        secret_hash text, pending_secret_hash text, pending_secret_expires_at timestamptz);
      create table agent_printers (id bigint primary key, tenant_id text not null, agent_id bigint not null);
      create table print_jobs (id bigint primary key, tenant_id text not null, agent_printer_id bigint,
        status text not null, notes text, actual_print_seconds numeric, actual_filament_grams numeric,
        updated_at timestamptz default now());
      create table agent_commands (id bigint primary key, tenant_id text not null, agent_id bigint not null,
        command text not null, payload jsonb not null, status text not null, result jsonb,
        requested_by_user_id text, created_at timestamptz default now(), started_at timestamptz,
        completed_at timestamptz, lease_expires_at timestamptz);
      create table operational_audit_events (id bigserial primary key, tenant_id text not null,
        action text, actor_type text, actor_id text, entity_type text, entity_id text, details jsonb,
        created_at timestamptz default now());
      create table tenants (id text primary key, billing_enforcement_exempt boolean);
      create table tenant_subscriptions (tenant_id text, status text, cancel_at_period_end boolean,
        current_period_end timestamptz, trial_ends_at timestamptz, grace_ends_at timestamptz, plan_id bigint);
      create table platform_plans (id bigint, code text, name text, limits jsonb, features jsonb, active boolean);
      create table users (id bigint, tenant_id text, status text, role text, email_hash text);
      create table tenant_memberships (user_id bigint, tenant_id text, status text, role text);
      create table platform_super_admins (user_id bigint, status text);
      create function reject_reconciliation_audit() returns trigger language plpgsql as $$
        begin raise exception 'AUDIT_UNAVAILABLE'; end $$;
      grant usage on schema ${schema} to ${role};
      grant select, insert, update, delete on all tables in schema ${schema} to ${role};
      grant usage, select on all sequences in schema ${schema} to ${role}`)
    for (const table of ['agent_printers', 'print_jobs', 'agent_commands', 'operational_audit_events']) {
      await admin.query(`alter table ${schema}.${table} enable row level security;
        alter table ${schema}.${table} force row level security;
        create policy tenant_scope on ${schema}.${table}
        using (tenant_id = current_setting('app.tenant_id', true))
        with check (tenant_id = current_setting('app.tenant_id', true))`)
    }
    // Only connection context is adapted: every application query runs in PG.
    // Legacy query() bootstrap/preflight uses an administrative connection;
    // withTenant() must use the role below, which cannot bypass FORCE RLS.
    pool.connect = async () => {
      const client = await rawConnect()
      await client.query(`set role ${role}; set search_path to ${schema}; set statement_timeout to '8s'`)
      const privileges = (await client.query('select rolsuper, rolbypassrls from pg_roles where rolname=current_user')).rows[0]
      assert.deepEqual(privileges, { rolsuper: false, rolbypassrls: false })
      return { async query(sql, params) {
        const result = await client.query(sql, params)
        await afterQuery(sql, params, result, client.processID)
        return result
      }, release() { client.release() } }
    }
    pool.query = async (sql, params) => {
      const client = await rawConnect()
      try {
        await client.query(`reset role; set search_path to ${schema}; set statement_timeout to '8s'`)
        const result = await client.query(sql, params)
        await afterQuery(sql, params, result, client.processID)
        return result
      } finally { client.release() }
    }
    const startId = '9007199254740993'
    const requester = 'b67e643e-a3ce-48cb-a2d0-254dd7799e3a'
    const payload = { schemaVersion: 1, tenantId: 'tenant-a', agentId: '7', agentPrinterId: '9', printJobId: '88',
      startCommandId: startId, outcome: 'verified_stopped', reason: 'Impressora parada e fila fisica conferida.',
      requestedByUserId: requester, requestedAt: '2026-12-11T12:00:00.000Z' }
    const completion = (alreadyResolved = false) => ({ success: true, result: { success: true,
      code: 'PRINT_START_RECONCILED', result: { reconciled: true, alreadyResolved, outcome: 'verified_stopped',
        printJobId: '88', startCommandId: startId, agentPrinterId: '9' } } })
    const request = async (body = completion(), handler = handleAgentCommandComplete, agentId = '7') => {
      const req = Readable.from([JSON.stringify(body)])
      req.headers = { 'x-agent-id': agentId, 'x-agent-secret': 'fixture-secret' }
      const res = { writeHead(status) { this.status = status }, end(value) { this.body = JSON.parse(String(value)) } }
      await handler(req, res, '14')
      return res
    }
    const reset = async () => {
      afterQuery = async () => {}
      await admin.query(`drop trigger if exists fail_audit on operational_audit_events;
        truncate agents, agent_printers, print_jobs, agent_commands, operational_audit_events, tenants;
        insert into agents values (7, 'tenant-a', 'online', '${crypto.createHash('sha256').update('fixture-secret').digest('hex')}', null, null),
          (8, 'tenant-b', 'online', '${crypto.createHash('sha256').update('fixture-secret').digest('hex')}', null, null);
        insert into agent_printers values (9, 'tenant-a', 7), (10, 'tenant-b', 8);
        insert into print_jobs values (88, 'tenant-a', 9, 'starting', 'original', 12, 3, now()),
          (89, 'tenant-b', 10, 'starting', 'foreign', 5, 1, now());
        insert into tenants values ('tenant-a', true), ('tenant-b', true)`)
      await admin.query(`insert into agent_commands (id, tenant_id, agent_id, command, payload, status, result,
          requested_by_user_id, started_at, completed_at, lease_expires_at) values
        ($1, 'tenant-a', 7, 'start_print', '{"printJobId":"88","agentPrinterId":"9"}', 'completed',
          '{"success":true,"result":{"startConfirmation":"unconfirmed"}}', $2, now(), now(), null),
        (14, 'tenant-a', 7, 'reconcile_print_start', $3::jsonb, 'running', null, $2, now(), null, now()+interval '3 minutes')`,
      [startId, requester, JSON.stringify(payload)])
    }
    const snapshot = async () => ({
      jobs: (await admin.query('select * from print_jobs order by id')).rows,
      start: (await admin.query('select * from agent_commands where id=$1', [startId])).rows[0]
    })
    const command = async () => (await admin.query('select * from agent_commands where id=14')).rows[0]
    const auditCount = async () => Number((await admin.query('select count(*) from operational_audit_events')).rows[0].count)
    const observeBlocked = async (operation, pid) => {
      let done = false
      operation.then(() => { done = true })
      for (let i = 0; i < 250; i++) {
        if ((await admin.query('select cardinality(pg_blocking_pids($1)) > 0 as blocked', [pid])).rows[0].blocked) return
        assert.equal(done, false, 'operation completed before a PostgreSQL lock was observed')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.fail('No PostgreSQL lock observed')
    }
    const pauseCompletion = () => {
      const reached = deferred()
      const release = deferred()
      const second = deferred()
      let paused = false
      afterQuery = async (sql, params, result, pid) => {
        if (paused && sql === 'begin') second.resolve(pid)
        if (!paused && sql.includes('returning id, command, status, result, completed_at')) {
          paused = true
          reached.resolve()
          await release.promise
        }
      }
      return { wait: operation => Promise.race([reached.promise, operation.then(outcome => {
        assert.fail(`Completion settled before pausing: ${JSON.stringify(outcome)}`)
      })]), second: second.promise, release: release.resolve }
    }

    await t.test('RLS hides foreign rows and rejects a write from the application role', async () => {
      await reset()
      const visible = await db.withTenant('tenant-a', client => client.query('select id from print_jobs'))
      assert.deepEqual(visible.rows.map(row => row.id), ['88'])
      await assert.rejects(db.withTenant('tenant-a', client => client.query(
        "insert into print_jobs (id,tenant_id,status) values (90,'tenant-b','starting')")), error => error.code === '42501')
      assert.equal((await request(completion(), handleAgentCommandComplete, '8')).status, 404)
      assert.equal((await command()).status, 'running')
    })
    await t.test('success and reply-loss replay persist one audit and preserve business records and bigint', async () => {
      await reset()
      const before = await snapshot()
      assert.equal((await request()).status, 200)
      assert.equal((await command()).result.result.startCommandId, startId)
      assert.equal((await command()).requested_by_user_id, requester)
      assert.equal((await request(completion(true))).status, 200)
      assert.equal(await auditCount(), 1)
      assert.deepEqual(await snapshot(), before)
    })
    await t.test('an audit exception rolls back the command result and the next retry succeeds', async () => {
      await reset()
      const before = await snapshot()
      await admin.query('create trigger fail_audit before insert on operational_audit_events for each row execute function reject_reconciliation_audit()')
      await assert.rejects(request(), error => error.message.includes('AUDIT_UNAVAILABLE'))
      assert.equal((await command()).status, 'running')
      assert.equal((await command()).result, null)
      assert.equal(await auditCount(), 0)
      assert.deepEqual(await snapshot(), before)
      await admin.query('drop trigger fail_audit on operational_audit_events')
      assert.equal((await request()).status, 200)
      assert.equal(await auditCount(), 1)
    })
    await t.test('actual pending polling emits a recoverable timeout and late completion drains once', async () => {
      await reset()
      const before = await snapshot()
      await admin.query("update agent_commands set lease_expires_at=now()-interval '1 second' where id=14")
      const pending = await request({}, handleAgentCommandsPending)
      assert.equal(pending.status, 200)
      assert.equal(pending.body.command, null)
      assert.deepEqual((await command()).result, { success: false,
        error: 'O Agent nao concluiu o comando dentro do tempo esperado.', code: 'RECONCILIATION_LEASE_EXPIRED', reconciliationCommandId: '14' })
      assert.equal((await request(completion(true))).status, 200)
      assert.equal((await request()).status, 200)
      assert.equal(await auditCount(), 1)
      assert.deepEqual(await snapshot(), before)
    })
    for (const different of [false, true]) {
      await t.test(`concurrent completions ${different ? 'reject divergence' : 'replay'} after an observed PostgreSQL lock`, async () => {
        await reset()
        const before = await snapshot()
        const pause = pauseCompletion()
        const first = settle(request())
        await pause.wait(first)
        const second = settle(request(different ? { success: false, result: { success: false, error: 'Different result' } } : completion(true)))
        try { await observeBlocked(second, await pause.second) } finally { pause.release() }
        const results = await Promise.all([first, second])
        assert.equal(results[0].error, undefined)
        assert.equal(results[1].error, undefined)
        assert.equal(results[0].value.status, 200)
        assert.equal(results[1].value.status, different ? 409 : 200)
        assert.equal(await auditCount(), 1)
        assert.deepEqual(await snapshot(), before)
      })
    }
    await t.test('completion waits for the job lock and rejects a concurrently superseding start', async () => {
      await reset()
      const creator = await rawConnect()
      const started = deferred()
      let operation
      try {
        await creator.query(`set role ${role}; set search_path to ${schema}; begin;
          select set_config('app.tenant_id','tenant-a',true);
          select id from print_jobs where id=88 for update;
          insert into agent_commands (id,tenant_id,agent_id,command,payload,status,started_at)
            values (9007199254740994,'tenant-a',7,'start_print','{"printJobId":"88","agentPrinterId":"9"}','running',now())`)
        afterQuery = async (sql, params, result, pid) => { if (sql === 'begin') started.resolve(pid) }
        operation = settle(request())
        await observeBlocked(operation, await started.promise)
      } finally { await creator.query('commit'); creator.release() }
      const outcome = await operation
      assert.equal(outcome.error, undefined)
      assert.equal(outcome.value.status, 409)
      assert.equal((await command()).status, 'running')
      assert.equal(await auditCount(), 0)
    })
    await t.test('a competing server timeout waits for completion and cannot overwrite its result', async () => {
      await reset()
      await admin.query("update agent_commands set lease_expires_at=now()-interval '1 second' where id=14")
      const pause = pauseCompletion()
      const first = settle(request())
      await pause.wait(first)
      const polling = settle(request({}, handleAgentCommandsPending))
      // pending performs an entitlement transaction before its expiration UPDATE;
      // observe the actual waiting query rather than a timer or mocked lock.
      try {
        let blocked = false
        for (let i = 0; i < 250 && !blocked; i++) {
          blocked = Boolean((await admin.query(`select 1 from pg_stat_activity
            where query like '%update agent_commands%' and query like '%coalesce(lease_expires_at%'
              and wait_event_type='Lock' and cardinality(pg_blocking_pids(pid)) > 0 limit 1`)).rowCount)
          if (!blocked) await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.equal(blocked, true, 'pending expiry must be observed waiting on the completion transaction')
      } finally { pause.release() }
      const outcomes = await Promise.all([first, polling])
      assert.equal(outcomes[0].error, undefined)
      assert.equal(outcomes[1].error, undefined)
      assert.equal(outcomes[0].value.status, 200)
      assert.equal(outcomes[1].value.status, 200)
      assert.equal((await command()).status, 'completed')
      assert.equal((await command()).result.code, 'PRINT_START_RECONCILED')
      assert.equal(await auditCount(), 1)
    })
  } finally {
    afterQuery = async () => {}
    if (pool) {
      pool.connect = rawConnect
      pool.query = rawQuery
      await pool.end()
    }
    if (created) await admin.query(`drop schema ${schema} cascade; drop role ${role}`)
    await admin.end()
  }
})

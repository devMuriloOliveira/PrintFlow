import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const enabled = process.env.FILA_CAPABILITY_TEST_PORT === '55462'
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const settle = promise => promise.then(value => ({ value }), error => ({ error }))
const waitForQueryStart = async (started, operation, timeoutMs = 3000) => {
  let timer
  try {
    return await Promise.race([
      started,
      operation.then(outcome => {
        throw new Error('Gate finished before reaching the Agent row lock', { cause: outcome.error })
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for the Agent row lock')), timeoutMs)
      })
    ])
  } finally { clearTimeout(timer) }
}

test('row-lock synchronization fails promptly when the gate finishes or never reaches the query', async () => {
  const pending = deferred().promise
  await assert.rejects(waitForQueryStart(pending, settle(Promise.resolve({ status: 409 }))), /Gate finished/)
  const failure = new Error('Fixture query failed')
  await assert.rejects(waitForQueryStart(pending, settle(Promise.reject(failure))), error => error.cause === failure)
  await assert.rejects(waitForQueryStart(pending, pending, 20), /Timed out/)
  assert.equal(await waitForQueryStart(Promise.resolve(42), pending), 42)
})

test('reconciliation capability uses PostgreSQL timestamps, credential invalidation and row locks', {
  skip: enabled ? false : 'Requer cluster descartavel dedicado verificado em 127.0.0.1:55462.', timeout: 60_000
}, async t => {
  const admin = new pg.Client({ host: '127.0.0.1', port: 55462, user: 'metrics_command_test', database: 'postgres', connectionTimeoutMillis: 3000 })
  await admin.connect()
  const schema = `capability_${process.pid}_${Date.now()}`
  const role = `${schema}_app`
  let created = false
  let pool, rawConnect, rawQuery
  let beforeQuery = async () => {}
  try {
    // This opt-in fixture neither starts a server nor runs application migrations.
    // Identity is checked before creating any schema, role or table.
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
    const { handleAgentHeartbeat, handleAgentVerify, handleAgentPair, handleAgentCredentialRotateConfirm } = await import('../src/routes/agents.js')
    const { handlePrintJobStartReconciliation } = await import('../src/routes/printJobs.js')
    const { createToken } = await import('../src/auth/token.js')

    await admin.query(`create schema ${schema}; create role ${role} nologin nosuperuser nobypassrls`)
    created = true
    await admin.query(`set search_path to ${schema};
      create table agents (id bigserial primary key, tenant_id text not null, name text, machine_name text,
        platform text, architecture text, agent_version text, status text, secret_hash text,
        secret_rotated_at timestamptz, pending_secret_hash text, pending_credential_version int,
        pending_secret_expires_at timestamptz, credential_version int default 1, runtime_health jsonb,
        last_seen_at timestamptz, created_at timestamptz default now(), updated_at timestamptz,
        unique (tenant_id, machine_name));
      create table agent_printers (id bigint primary key, tenant_id text not null, agent_id bigint not null);
      create table print_jobs (id bigint primary key, tenant_id text not null, agent_printer_id bigint, status text not null);
      create table agent_commands (id bigserial primary key, tenant_id text not null, agent_id bigint,
        command text not null, payload jsonb not null, status text not null, result jsonb,
        requested_by_user_id text, created_at timestamptz default now());
      create table operational_audit_events (id bigserial primary key, tenant_id text not null,
        action text, actor_type text, actor_id text, entity_type text, entity_id text, details jsonb,
        created_at timestamptz default now());
      create table tenants (id text primary key, name text, billing_enforcement_exempt boolean);
      create table tenant_subscriptions (tenant_id text, status text, cancel_at_period_end boolean,
        current_period_end timestamptz, trial_ends_at timestamptz, grace_ends_at timestamptz, plan_id bigint);
      create table platform_plans (id bigint, code text, name text, limits jsonb, features jsonb, active boolean);
      create table users (id bigint, tenant_id text, name text, email text, email_hash text, role text, status text, token_version int);
      create table tenant_memberships (user_id bigint, tenant_id text, role text, status text);
      create table refresh_tokens (tenant_id text, user_id text, session_id text, revoked_at timestamptz,
        expires_at timestamptz, last_seen_at timestamptz, ip_masked text, device_label text, user_agent text);
      create table platform_super_admins (user_id bigint, status text);
      create table agent_pairing_codes (id bigint, tenant_id text, code_hash text, used_at timestamptz,
        expires_at timestamptz, issuer_user_id text);
      grant usage on schema ${schema} to ${role};
      grant select, insert, update, delete on all tables in schema ${schema} to ${role};
      grant usage, select on all sequences in schema ${schema} to ${role}`)
    for (const table of ['agents', 'agent_printers', 'print_jobs', 'agent_commands', 'operational_audit_events', 'users', 'tenant_memberships', 'refresh_tokens', 'agent_pairing_codes']) {
      await admin.query(`alter table ${table} enable row level security;
        alter table ${table} force row level security;
        create policy tenant_scope on ${table}
          using (tenant_id = current_setting('app.tenant_id', true))
          with check (tenant_id = current_setting('app.tenant_id', true))`)
    }
    // Adapt only connection context; all application statements execute in PG.
    // Bootstrap query() is administrative as in the existing Agent handlers;
    // withTenant() uses a role that cannot bypass FORCE RLS.
    pool.connect = async () => {
      const client = await rawConnect()
      await client.query(`set role ${role}; set search_path to ${schema}; set statement_timeout to '8s'`)
      assert.deepEqual((await client.query('select rolsuper, rolbypassrls from pg_roles where rolname=current_user')).rows[0],
        { rolsuper: false, rolbypassrls: false })
      return { async query(sql, params) {
        await beforeQuery(sql, client.processID)
        return client.query(sql, params)
      }, release() { client.release() } }
    }
    pool.query = async (sql, params) => {
      const client = await rawConnect()
      try {
        await client.query(`reset role; set search_path to ${schema}; set statement_timeout to '8s'`)
        await beforeQuery(sql, client.processID)
        return await client.query(sql, params)
      } finally { client.release() }
    }
    const secret = 'fixture-secret'
    const secretHash = crypto.createHash('sha256').update(secret).digest('hex')
    const headers = agentSecret => ({ 'x-agent-id': '7', 'x-agent-secret': agentSecret })
    const request = async (handler, body, requestHeaders = headers(secret), id) => {
      const req = Readable.from([JSON.stringify(body)])
      req.headers = requestHeaders
      req.socket = { remoteAddress: '127.0.0.1' }
      const res = { writeHead(status) { this.status = status }, end(value) { this.body = JSON.parse(String(value)) } }
      await handler(req, res, id)
      return res
    }
    const gate = () => request(handlePrintJobStartReconciliation, {
      agentId: '7', agentPrinterId: '9', startCommandId: '12', outcome: 'verified_stopped',
      confirmPrinterStopped: true, reason: 'Impressora parada e fila fisica conferida.'
    }, { authorization: `Bearer ${createToken({ id: '1', tenantId: 'tenant-a', role: 'owner' }, { sessionId: 'fixture-session' })}` }, '88')
    const health = (agentSecret = secret, runtimeHealth = { status: 'healthy', capabilities: { reconcilePrintStart: 1 } }) =>
      request(handleAgentHeartbeat, { version: '0.1.38', runtimeHealth }, headers(agentSecret))
    const reset = async () => {
      beforeQuery = async () => {}
      await admin.query(`truncate agents, agent_printers, print_jobs, agent_commands, operational_audit_events,
        tenants, users, tenant_memberships, refresh_tokens, agent_pairing_codes;
        insert into tenants values ('tenant-a','Fixture A',true), ('tenant-b','Fixture B',true);
        insert into users values (1,'tenant-a','Fixture','fixture@example.test','','owner','active',0);
        insert into tenant_memberships values (1,'tenant-a','owner','active');
        insert into refresh_tokens (tenant_id,user_id,session_id,expires_at)
          values ('tenant-a','1','fixture-session',now()+interval '1 hour');
        insert into agents (id,tenant_id,machine_name,status,agent_version,secret_hash,secret_rotated_at)
          values (7,'tenant-a','fixture-machine','online','0.1.38','${secretHash}',now()-interval '1 day'),
            (8,'tenant-b','foreign-machine','online','0.1.38','${secretHash}',now()-interval '1 day');
        insert into agent_printers values (9,'tenant-a',7), (10,'tenant-b',8);
        insert into print_jobs values (88,'tenant-a',9,'starting'), (89,'tenant-b',10,'starting');
        insert into agent_commands (id,tenant_id,agent_id,command,payload,status,result)
          values (12,'tenant-a',7,'start_print','{"printJobId":"88","agentPrinterId":"9"}','completed',
            '{"success":true,"result":{"startConfirmation":"unconfirmed"}}');
        select setval('agent_commands_id_seq',100,true)`)
    }
    const snapshot = async () => (await admin.query('select runtime_health, secret_rotated_at from agents where id=7')).rows[0]
    const effects = async () => ({
      commands: Number((await admin.query("select count(*) from agent_commands where command='reconcile_print_start'")).rows[0].count),
      audits: Number((await admin.query('select count(*) from operational_audit_events')).rows[0].count),
      jobs: (await admin.query('select * from print_jobs order by id')).rows
    })

    await t.test('heartbeat records DB time and removes stale capabilities for malformed or downgraded clients', async () => {
      await reset()
      const before = Number((await admin.query('select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms')).rows[0].ms)
      assert.equal((await health(secret, { capabilities: { reconcilePrintStart: 1 }, recordedAtMs: 9_999_999_999_999 })).status, 200)
      const stored = (await snapshot()).runtime_health
      const after = Number((await admin.query('select ceil(extract(epoch from clock_timestamp())*1000)::bigint as ms')).rows[0].ms)
      assert.equal(stored.capabilities.reconcilePrintStart, 1)
      assert.ok(Number.isSafeInteger(stored.recordedAtMs) && stored.recordedAtMs >= before && stored.recordedAtMs <= after)
      for (const runtimeHealth of [undefined, null, [], 'invalid', { capabilities: { reconcilePrintStart: '1' } }, {}]) {
        await health()
        assert.equal((await request(handleAgentHeartbeat, { version: '0.1.37', runtimeHealth })).status, 200)
        assert.equal((await snapshot()).runtime_health.capabilities?.reconcilePrintStart, undefined)
        assert.equal((await gate()).status, 409)
      }
      assert.deepEqual((await effects()).commands, 0)
      assert.equal((await effects()).audits, 0)
    })
    await t.test('recent verify cannot renew an expired health capability, and replay survives going offline', async () => {
      await reset()
      await health()
      await admin.query(`update agents set runtime_health=jsonb_set(runtime_health,'{recordedAtMs}',
        to_jsonb(floor(extract(epoch from clock_timestamp())*1000-300000)::bigint)) where id=7`)
      assert.equal((await request(handleAgentVerify, {})).status, 200)
      assert.equal((await gate()).status, 409)
      assert.equal((await effects()).commands, 0)
      await health()
      assert.equal((await gate()).status, 202)
      await admin.query("update agents set status='offline',runtime_health=null where id=7")
      assert.equal((await gate()).status, 200)
      assert.equal((await effects()).commands, 1)
      assert.equal((await effects()).audits, 1)
    })
    await t.test('credential rotation and full re-pairing invalidate previous runtime capabilities', async () => {
      await reset()
      await health()
      const pendingSecret = 'fixture-pending-secret'
      await admin.query(`update agents set pending_secret_hash=$1,pending_credential_version=2,
        pending_secret_expires_at=now()+interval '5 minutes' where id=7`,
      [crypto.createHash('sha256').update(pendingSecret).digest('hex')])
      assert.equal((await request(handleAgentCredentialRotateConfirm, {}, headers(pendingSecret))).status, 200)
      assert.equal((await snapshot()).runtime_health.capabilities?.reconcilePrintStart, undefined)
      assert.equal((await gate()).status, 409)
      await health(pendingSecret)
      const code = 'PF-CAPABILITY-TEST'
      await admin.query(`insert into agent_pairing_codes (id,tenant_id,code_hash,expires_at)
        values (1,'tenant-a',$1,now()+interval '5 minutes')`, [crypto.createHash('sha256').update(code).digest('hex')])
      const paired = await request(handleAgentPair, { code, machineName: 'fixture-machine', version: '0.1.38', platform: 'win32', architecture: 'x64' }, {})
      assert.equal(paired.status, 201)
      assert.equal(String(paired.body.agentId), '7')
      assert.equal((await snapshot()).runtime_health.capabilities?.reconcilePrintStart, undefined)
      assert.equal((await gate()).status, 409)
      assert.equal((await health(paired.body.agentSecret)).status, 200)
      assert.equal((await gate()).status, 202)
      assert.equal((await effects()).jobs[0].status, 'starting')
    })
    await t.test('gate waits for the Agent row and rejects health expired while another transaction holds it', async () => {
      await reset()
      await health()
      const holder = await rawConnect()
      const started = deferred()
      let operation
      try {
        await holder.query(`reset role; set search_path to ${schema}; set statement_timeout to '8s'; begin;
          select id from agents where id=7 for update;
          update agents set runtime_health=jsonb_set(runtime_health,'{recordedAtMs}',
            to_jsonb(floor(extract(epoch from clock_timestamp())*1000-300000)::bigint)) where id=7`)
        beforeQuery = async (sql, pid) => { if (sql.includes('credential_changed_at_ms')) started.resolve(pid) }
        operation = settle(gate())
        const pid = await waitForQueryStart(started.promise, operation)
        let blocked = false
        for (let index = 0; index < 200 && !blocked; index++) {
          blocked = (await admin.query('select cardinality(pg_blocking_pids($1)) > 0 as blocked', [pid])).rows[0].blocked
          if (!blocked) await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.equal(blocked, true, 'gate must actually wait for the Agent row lock')
      } finally {
        try { await holder.query('commit') }
        finally { holder.release() }
      }
      const outcome = await operation
      assert.equal(outcome.error, undefined)
      assert.equal(outcome.value.status, 409)
      assert.equal((await effects()).commands, 0)
      assert.equal((await effects()).audits, 0)
    })
    await t.test('tenant RLS and exact job identity prevent capability reuse across tenants', async () => {
      await reset()
      await health()
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query("select set_config('app.tenant_id','tenant-a',true)")
        assert.equal((await client.query('select id from agents where id=8 for update')).rowCount, 0)
      } finally { await client.query('rollback'); client.release() }
      await admin.query('update print_jobs set agent_printer_id=10 where id=88')
      assert.equal((await gate()).status, 404)
      assert.equal((await effects()).commands, 0)
    })
  } finally {
    beforeQuery = async () => {}
    if (pool) { pool.connect = rawConnect; pool.query = rawQuery; await pool.end() }
    if (created) await admin.query(`drop schema ${schema} cascade; drop role ${role}`)
    await admin.end()
  }
})

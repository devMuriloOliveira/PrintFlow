import assert from 'node:assert/strict'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

test('reconciliation context reads real PostgreSQL lateral joins under tenant RLS', {
  skip: process.env.FILA_CONTEXT_TEST_PORT === '55462' ? false : 'Requer cluster descartavel dedicado em 127.0.0.1:55462.',
  timeout: 60_000
}, async t => {
  const admin = new pg.Client({ host: '127.0.0.1', port: 55462, user: 'metrics_command_test', database: 'postgres', connectionTimeoutMillis: 3000 })
  await admin.connect()
  const schema = `recon_context_${process.pid}_${Date.now()}`
  const role = `${schema}_app`
  let schemaCreated = false, roleCreated = false, pool, rawConnect, rawQuery
  try {
    // No DDL before checking the dedicated cluster's complete identity.
    const identity = (await admin.query(`select inet_server_addr()::text as address, inet_server_port() as port,
      current_database() as database, current_user as role, current_setting('data_directory') as directory`)).rows[0]
    assert.deepEqual({ ...identity, directory: undefined }, {
      address: '127.0.0.1/32', port: 55462, database: 'postgres', role: 'metrics_command_test', directory: undefined
    })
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
    const { handlePrintJobStartReconciliationContext } = await import('../src/routes/printJobs.js')
    const { createToken } = await import('../src/auth/token.js')

    await admin.query(`create schema ${schema}`)
    schemaCreated = true
    await admin.query(`create role ${role} nologin nosuperuser nobypassrls`)
    roleCreated = true
    await admin.query(`set search_path to ${schema};
      create table agents (id bigint primary key, tenant_id text not null, status text,
        runtime_health jsonb, secret_rotated_at timestamptz, created_at timestamptz default now());
      create table agent_printers (id bigint primary key, tenant_id text not null, agent_id bigint);
      create table print_jobs (id bigint primary key, tenant_id text not null, agent_printer_id bigint, status text);
      create table agent_commands (id bigint primary key, tenant_id text not null, agent_id bigint,
        command text, payload jsonb, status text, result jsonb);
      create table tenants (id text primary key, name text, billing_enforcement_exempt boolean);
      create table tenant_subscriptions (tenant_id text, status text, cancel_at_period_end boolean,
        current_period_end timestamptz, trial_ends_at timestamptz, grace_ends_at timestamptz, plan_id bigint);
      create table platform_plans (id bigint, code text, name text, limits jsonb, features jsonb, active boolean);
      create table users (id bigint, tenant_id text, name text, email text, email_hash text, role text, status text, token_version int);
      create table tenant_memberships (user_id bigint, tenant_id text, role text, status text);
      create table refresh_tokens (tenant_id text, user_id text, session_id text, revoked_at timestamptz,
        expires_at timestamptz, last_seen_at timestamptz, ip_masked text, device_label text, user_agent text);
      create table platform_super_admins (user_id bigint, status text);
      grant usage on schema ${schema} to ${role};
      grant select, insert, update, delete on all tables in schema ${schema} to ${role}`)
    for (const table of ['agents', 'agent_printers', 'print_jobs', 'agent_commands', 'users', 'tenant_memberships', 'refresh_tokens']) {
      await admin.query(`alter table ${table} enable row level security;
        alter table ${table} force row level security;
        create policy tenant_scope on ${table}
          using (tenant_id = current_setting('app.tenant_id', true))
          with check (tenant_id = current_setting('app.tenant_id', true))`)
    }
    pool.connect = async () => {
      const client = await rawConnect()
      try {
        await client.query(`set role ${role}; set search_path to ${schema}; set statement_timeout to '8s'`)
        assert.deepEqual((await client.query('select rolsuper, rolbypassrls from pg_roles where rolname=current_user')).rows[0],
          { rolsuper: false, rolbypassrls: false })
        return client
      } catch (error) { client.release(); throw error }
    }
    // Authentication bootstrap is administrative, matching the application's query() path.
    // The context itself runs through real withTenant() with a non-bypass RLS role.
    pool.query = async (sql, params) => {
      const client = await rawConnect()
      try {
        await client.query(`reset role; set search_path to ${schema}; set statement_timeout to '8s'`)
        return await client.query(sql, params)
      } finally { client.release() }
    }
    const request = async (id = '88', authenticated = true) => {
      const req = Readable.from([])
      req.headers = authenticated ? { authorization: `Bearer ${createToken({ id: '1', tenantId: 'tenant-a', role: 'owner' }, { sessionId: 'context-session' })}` } : {}
      req.socket = { remoteAddress: '127.0.0.1' }
      const res = { writeHead(status) { this.status = status }, end(value) { this.body = JSON.parse(String(value)) } }
      await handlePrintJobStartReconciliationContext(req, res, id)
      return res
    }
    const reset = async () => {
      await admin.query(`truncate agents, agent_printers, print_jobs, agent_commands, tenants, users, tenant_memberships, refresh_tokens;
        insert into tenants values ('tenant-a','Fixture A',true), ('tenant-b','Fixture B',true);
        insert into users values (1,'tenant-a','Fixture','fixture@example.test','','owner','active',0);
        insert into tenant_memberships values (1,'tenant-a','producao','active');
        insert into refresh_tokens (tenant_id,user_id,session_id,expires_at)
          values ('tenant-a','1','context-session',now()+interval '1 hour');
        insert into agents (id,tenant_id,status,runtime_health,secret_rotated_at)
          values (7,'tenant-a','online',jsonb_build_object('capabilities',jsonb_build_object('reconcilePrintStart',1),
            'recordedAtMs',floor(extract(epoch from clock_timestamp())*1000)::bigint),now()-interval '1 day'),
            (8,'tenant-b','online',null,now()-interval '1 day');
        insert into agent_printers values (9,'tenant-a',7), (10,'tenant-b',8);
        insert into print_jobs values (88,'tenant-a',9,'starting'), (89,'tenant-b',10,'starting');
        insert into agent_commands values
          (11,'tenant-a',7,'start_print','{"job":{"id":"88"},"agentPrinterId":"9"}','completed',
            '{"result":{"startConfirmation":"confirmed"}}'),
          (12,'tenant-a',7,'start_print','{"printJobId":"88","agentPrinterId":"9","password":"fixture-private"}',
            'completed','{"success":true,"result":{"success":true,"startConfirmation":"unconfirmed"}}'),
          (99,'tenant-b',8,'start_print','{"printJobId":"88","agentPrinterId":"9"}','failed','{}')`)
    }
    const productionSnapshot = async () => (await admin.query(`select jsonb_build_object(
      'agents',(select jsonb_agg(a order by id) from agents a),
      'printers',(select jsonb_agg(p order by id) from agent_printers p),
      'jobs',(select jsonb_agg(j order by id) from print_jobs j),
      'commands',(select jsonb_agg(c order by id) from agent_commands c)) as value`)).rows[0].value

    await t.test('latest attempt is tenant-scoped and reads do not change production records', async () => {
      await reset()
      const before = await productionSnapshot()
      const response = await request()
      assert.equal(response.status, 200)
      assert.equal(response.body.currentStart.commandId, '12')
      assert.deepEqual(response.body.eligibility, { eligible: true, blockers: [] })
      assert.equal(response.body.safety.submissionEnabled, false)
      assert.equal(response.body.safety.localIdentityVerified, false)
      assert.equal(JSON.stringify(response.body).includes('fixture-private'), false)
      assert.deepEqual(await productionSnapshot(), before)
      assert.equal((await request('89')).status, 404)
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query("select set_config('app.tenant_id','tenant-a',true)")
        assert.equal((await client.query('select id from agents where id=8')).rowCount, 0)
      } finally { try { await client.query('rollback') } finally { client.release() } }
    })
    await t.test('persisted permissions, absent attempts and revoked bindings fail closed', async () => {
      await reset()
      assert.equal((await request('88', false)).status, 401)
      await admin.query("update tenant_memberships set role='financeiro'")
      assert.equal((await request()).status, 403)
      await admin.query("update tenant_memberships set role='usuario'; delete from agent_commands where tenant_id='tenant-a'")
      const legacy = await request()
      assert.equal(legacy.status, 200)
      assert.equal(legacy.body.currentStart, null)
      assert.ok(legacy.body.eligibility.blockers.includes('START_IDENTITY_UNAVAILABLE'))
      await reset()
      await admin.query("update agents set status='revoked' where id=7")
      assert.ok((await request()).body.eligibility.blockers.includes('AGENT_BINDING_UNAVAILABLE'))
    })
    await t.test('all reconciliation attempts are inspected, including current attempts hidden by a newer old attempt', async () => {
      await reset()
      await admin.query(`insert into agent_commands values
        (13,'tenant-a',7,'reconcile_print_start','{"printJobId":"88","startCommandId":"12"}','failed','{}'),
        (14,'tenant-a',7,'reconcile_print_start','{"printJobId":"88","startCommandId":"11"}','completed','{}')`)
      const current = await request()
      assert.equal(current.body.reconciliation.commandId, '14')
      assert.deepEqual(current.body.eligibility.blockers, ['RECONCILIATION_ALREADY_REQUESTED'])
      await admin.query('delete from agent_commands where id=13')
      assert.equal((await request()).body.eligibility.eligible, true)
      await admin.query("update agent_commands set status='running' where id=14")
      assert.deepEqual((await request()).body.eligibility.blockers, ['RECONCILIATION_PENDING'])
    })
    await t.test('BIGINT text remains exact while unsafe numeric JSON printer identifiers are blocked', async () => {
      await reset()
      await admin.query(`update agent_printers set id=9007199254740993 where id=9;
        update print_jobs set id=9007199254740995,agent_printer_id=9007199254740993 where id=88;
        update agent_commands set payload='{"printJobId":"9007199254740995","agentPrinterId":"9007199254740993"}'
          where id=12`)
      const exact = await request('9007199254740995')
      assert.equal(exact.status, 200)
      assert.equal(exact.body.printJobId, '9007199254740995')
      assert.equal(exact.body.agentPrinterId, '9007199254740993')
      assert.equal(exact.body.eligibility.eligible, true)
      await admin.query(`update agent_commands set payload=jsonb_set(payload,'{agentPrinterId}','9007199254740993'::jsonb) where id=12`)
      assert.ok((await request('9007199254740995')).body.eligibility.blockers.includes('START_IDENTITY_UNAVAILABLE'))
    })
    await t.test('database time rejects stale capability and malformed confirmation JSON remains ineligible', async () => {
      await reset()
      await admin.query(`update agents set runtime_health=jsonb_set(runtime_health,'{recordedAtMs}',
        to_jsonb(floor(extract(epoch from clock_timestamp())*1000-300000)::bigint)) where id=7`)
      assert.deepEqual((await request()).body.eligibility.blockers, ['AGENT_CAPABILITY_UNAVAILABLE'])
      await reset()
      await admin.query(`update agent_commands set result='{"success":false,"result":{"startConfirmation":"unconfirmed"}}' where id=12`)
      assert.deepEqual((await request()).body.eligibility.blockers, ['START_NOT_ELIGIBLE'])
    })
  } finally {
    try {
      if (pool) { pool.connect = rawConnect; pool.query = rawQuery; await pool.end() }
    } finally {
      try {
        if (schemaCreated) await admin.query(`drop schema ${schema} cascade`)
        if (roleCreated) await admin.query(`drop role ${role}`)
      } finally { await admin.end() }
    }
  }
})

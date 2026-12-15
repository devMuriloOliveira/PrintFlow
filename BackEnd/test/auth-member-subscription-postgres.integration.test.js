import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const enabled = process.env.FILA_AUTH_MEMBER_TEST_PORT === '55448'
if (enabled) {
  process.env.DATABASE_URL = 'postgres://quota_test@127.0.0.1:55448/postgres'
  process.env.DB_SSL = 'false'
  process.env.AUTH_SECRET = 'a'.repeat(32)
  process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
  process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
  process.env.PLATFORM_SUPER_ADMIN_EMAILS = ''
}

test('bloqueio de membros FREE usa PostgreSQL e RLS sem apagar associação', { skip: enabled ? false : 'Requer PostgreSQL descartável verificado na porta 55448.' }, async () => {
  const { default: pg } = await import('pg')
  const adminPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: false })
  const admin = await adminPool.connect()
  const schema = `auth_member_${process.pid}_${Date.now()}`
  const role = 'auth_member_subscription_test'
  let appPool

  try {
    const identity = await admin.query(`
      select inet_server_addr()::text as address, inet_server_port() as port,
             current_database() as database, current_user as role,
             current_setting('data_directory') as data_directory
    `)
    assert.deepEqual(identity.rows[0], {
      address: '127.0.0.1/32', port: 55448, database: 'postgres', role: 'quota_test',
      data_directory: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp-free-quota-pg-20261209').replaceAll('\\', '/')
    })
    const roleInfo = await admin.query('select rolsuper, rolbypassrls from pg_roles where rolname = current_user')
    assert.equal(roleInfo.rows[0].rolsuper, true, 'A fixture administrativa deve usar o papel isolado conhecido')

    await admin.query(`create role ${role} nologin`)
    const testRole = await admin.query('select rolsuper, rolbypassrls from pg_roles where rolname = $1', [role])
    assert.deepEqual(testRole.rows[0], { rolsuper: false, rolbypassrls: false })
    await admin.query(`create schema ${schema}`)
    await admin.query(`
      create table ${schema}.tenants (id text primary key, billing_enforcement_exempt boolean not null default false);
      create table ${schema}.platform_plans (id text primary key, code text, name text, limits jsonb, features jsonb, active boolean);
      create table ${schema}.tenant_subscriptions (tenant_id text, plan_id text, status text, cancel_at_period_end boolean default false, current_period_end timestamptz, trial_ends_at timestamptz, grace_ends_at timestamptz);
      create table ${schema}.users (id text, tenant_id text, name text, email text, role text, status text, token_version integer);
      create table ${schema}.tenant_memberships (tenant_id text, user_id text, role text, status text);
      create table ${schema}.refresh_tokens (tenant_id text, user_id text, session_id text, token_hash text, expires_at timestamptz, revoked_at timestamptz, ip_masked text, device_label text, user_agent text, last_seen_at timestamptz);
      insert into ${schema}.tenants values ('tenant-a', false), ('tenant-b', false);
      insert into ${schema}.platform_plans values
        ('free', 'free', 'Gratis', '{}', '{"team":false}', true),
        ('pro', 'starter', 'PRO', '{"users":8}', '{"team":true}', true);
      insert into ${schema}.tenant_subscriptions (tenant_id, plan_id, status) values ('tenant-a', 'pro', 'active'), ('tenant-b', 'pro', 'active');
      insert into ${schema}.users values
        ('owner-a', 'tenant-a', 'Owner', 'owner@example.test', 'admin', 'active', 0),
        ('member-a', 'tenant-a', 'Membro', 'member@example.test', 'admin', 'active', 0);
      insert into ${schema}.tenant_memberships values
        ('tenant-a', 'owner-a', 'owner', 'active'), ('tenant-a', 'member-a', 'financeiro', 'active');
      insert into ${schema}.refresh_tokens (tenant_id, user_id, session_id, token_hash, expires_at, ip_masked, device_label, user_agent, last_seen_at)
      values ('tenant-a', 'owner-a', 'owner-session', 'owner-hash', now() + interval '1 day', '', '', '', now()),
             ('tenant-a', 'member-a', 'member-session', 'member-hash', now() + interval '1 day', '', '', '', now())
    `)

    for (const table of ['tenant_subscriptions', 'users', 'tenant_memberships', 'refresh_tokens']) {
      await admin.query(`alter table ${schema}.${table} enable row level security`)
      await admin.query(`alter table ${schema}.${table} force row level security`)
      await admin.query(`create policy tenant_scope on ${schema}.${table} using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true))`)
    }
    await admin.query(`alter table ${schema}.tenants enable row level security`)
    await admin.query(`alter table ${schema}.tenants force row level security`)
    await admin.query(`create policy tenant_scope on ${schema}.tenants using (id = current_setting('app.tenant_id', true)) with check (id = current_setting('app.tenant_id', true))`)
    await admin.query(`alter table ${schema}.platform_plans enable row level security`)
    await admin.query(`alter table ${schema}.platform_plans force row level security`)
    await admin.query(`create policy active_plans on ${schema}.platform_plans using (active = true)`)
    await admin.query(`grant usage on schema ${schema} to ${role}`)
    await admin.query(`grant select, insert, update, delete on all tables in schema ${schema} to ${role}`)

    const { pool } = await import('../src/db/pool.js')
    const rawConnect = pool.connect.bind(pool)
    const rawQuery = pool.query.bind(pool)
    const prepare = async (client) => {
      await client.query(`set role ${role}`)
      await client.query(`set search_path to ${schema}, public`)
      return client
    }
    pool.connect = async () => prepare(await rawConnect())
    pool.query = async (sql, params) => {
      const client = await prepare(await rawConnect())
      try { return await client.query(sql, params) } finally { client.release() }
    }
    appPool = pool

    const { validateAccessPayload, createSession } = await import('../src/repositories/authRepository.js')
    const memberPayload = { sub: 'member-a', tenantId: 'tenant-a', sid: 'member-session', tokenVersion: 0, role: 'owner' }
    assert.equal((await validateAccessPayload(memberPayload)).role, 'financeiro')

    await admin.query(`update ${schema}.tenant_subscriptions set plan_id = 'free' where tenant_id = 'tenant-a'`)
    assert.equal(await validateAccessPayload(memberPayload), null)
    await assert.rejects(createSession({ id: 'member-a', tenantId: 'tenant-a', role: 'financeiro', email: 'member@example.test' }), { code: 'subscription_member_blocked' })
    const unchanged = await admin.query(`select tm.role, tm.status, count(rt.*)::int as sessions from ${schema}.tenant_memberships tm left join ${schema}.refresh_tokens rt on rt.user_id = tm.user_id where tm.tenant_id = 'tenant-a' and tm.user_id = 'member-a' group by tm.role, tm.status`)
    assert.deepEqual(unchanged.rows[0], { role: 'financeiro', status: 'active', sessions: 1 })

    await admin.query(`update ${schema}.tenant_subscriptions set plan_id = 'pro' where tenant_id = 'tenant-a'`)
    assert.equal((await validateAccessPayload(memberPayload)).role, 'financeiro')
    const crossTenant = { ...memberPayload, tenantId: 'tenant-b' }
    assert.equal(await validateAccessPayload(crossTenant), null)
    const appIdentity = await appPool.connect()
    try {
      const roleCheck = await appIdentity.query('select current_user as role, current_setting(\'row_security\') as row_security')
      assert.equal(roleCheck.rows[0].role, role)
      assert.equal(roleCheck.rows[0].row_security, 'on')
      await appIdentity.query("select set_config('app.tenant_id', 'tenant-a', false)")
      const isolated = await appIdentity.query(`select * from ${schema}.users where tenant_id = 'tenant-b'`)
      assert.equal(isolated.rowCount, 0)
    } finally { appIdentity.release() }
  } finally {
    if (appPool) await appPool.end()
    await admin.query(`drop schema if exists ${schema} cascade`).catch(() => {})
    await admin.query(`drop role if exists ${role}`).catch(() => {})
    admin.release()
    await adminPool.end()
  }
})

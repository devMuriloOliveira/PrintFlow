import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const enabled = process.env.FILA_QUOTA_TEST_PORT === '55448'
if (enabled) {
  process.env.DATABASE_URL = 'postgres://quota_test@127.0.0.1:55448/postgres'
  process.env.DB_SSL = 'false'
  process.env.AUTH_SECRET = 'a'.repeat(32)
  process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
  process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
}

test('duas criacoes simultaneas nao ocupam a ultima vaga FREE', { skip: enabled ? false : 'Requer PostgreSQL descartavel na porta local 55448.' }, async () => {
  const { pool } = await import('../src/db/pool.js')
  const { assertTenantResourceLimit } = await import('../src/services/subscriptionEntitlements.js')
  const admin = await pool.connect()
  const schema = `quota_${process.pid}_${Date.now()}`
  try {
    const identity = await admin.query('select inet_server_addr()::text as address, inet_server_port() as port, current_database() as database, current_user as role')
    assert.deepEqual(identity.rows[0], { address: '127.0.0.1/32', port: 55448, database: 'postgres', role: 'quota_test' })
    const expectedDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp-free-quota-pg-20261209')
    const directory = (await admin.query('show data_directory')).rows[0].data_directory
    assert.equal(path.resolve(directory).toLowerCase(), expectedDirectory.toLowerCase(), 'O teste exige o diretorio descartavel dedicado')
    await admin.query(`create schema ${schema}`)
    await admin.query(`set search_path to ${schema}`)
    await admin.query(`create table tenants (id text primary key, billing_enforcement_exempt boolean);
      create table platform_plans (id text, code text, name text, limits jsonb, features jsonb, active boolean);
      create table tenant_subscriptions (tenant_id text, plan_id text, status text, cancel_at_period_end boolean, current_period_end timestamptz, trial_ends_at timestamptz, grace_ends_at timestamptz);
      create table products (id serial primary key, tenant_id text);
      insert into tenants values ('tenant-a', false);
      create table orders (id serial primary key, tenant_id text, order_date date);
      insert into platform_plans values ('free', 'free', 'FREE', '{"products":5,"ordersMonthly":15}', '{}', true);
      insert into tenant_subscriptions (tenant_id, plan_id, status, cancel_at_period_end) values ('tenant-a', 'free', 'active', false);
      insert into products (tenant_id) select 'tenant-a' from generate_series(1,4)`)
    let arrived = 0
    let releaseBoth
    const bothCounted = new Promise(resolve => { releaseBoth = resolve })
    const create = async () => {
      const client = await pool.connect()
      try {
        await client.query(`set search_path to ${schema}`)
        await client.query('begin')
        const wrapped = { query: async (sql, params) => {
          const result = await client.query(sql, params)
          if (sql.includes('count(*)::int as count from products')) {
            arrived++
            if (arrived === 2) releaseBoth()
            await Promise.race([bothCounted, new Promise(resolve => setTimeout(resolve, 500))])
          }
          return result
        } }
        await assertTenantResourceLimit(wrapped, 'tenant-a', 'products')
        await client.query("insert into products (tenant_id) values ('tenant-a')")
        await client.query('commit')
        return 'created'
      } catch (error) {
        await client.query('rollback')
        if (/maximo 5 products/.test(error.message)) return 'limited'
        throw error
      } finally { client.release() }
    }
    const result = await Promise.all([create(), create()])
    assert.deepEqual(result.sort(), ['created', 'limited'])
    assert.equal(Number((await admin.query('select count(*) from products')).rows[0].count), 5)
    await admin.query("insert into orders (tenant_id, order_date) select 'tenant-a', '2025-01-01'::date from generate_series(1,15); insert into orders (tenant_id, order_date) select 'tenant-a', '2025-02-01'::date from generate_series(1,14)")
    await admin.query('begin')
    await assert.rejects(assertTenantResourceLimit(admin, 'tenant-a', 'ordersMonthly', { orderDate: '2025-01-20' }), /maximo 15/)
    await admin.query('rollback')
    await admin.query('begin')
    await assert.doesNotReject(assertTenantResourceLimit(admin, 'tenant-a', 'ordersMonthly', { orderDate: '2025-02-20' }))
    await admin.query('rollback')
  } finally {
    admin.release()
    await pool.end()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const enabled = process.env.FILA_PRODUCT_QUOTA_TEST_PORT === '55461'
if (enabled) {
  process.env.DATABASE_URL = 'postgres://product_quota_test@127.0.0.1:55461/postgres'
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

test('upsert de produto preserva cota e auditoria sob exclusao e criacao concorrentes', {
  skip: enabled ? false : 'Requer PostgreSQL descartavel dedicado na porta local 55461.',
  timeout: 20_000
}, async (t) => {
  const { pool } = await import('../src/db/pool.js')
  const { createProduct } = await import('../src/repositories/productsRepository.js')
  const admin = await pool.connect()
  const originalConnect = pool.connect.bind(pool)
  const schema = `product_quota_${process.pid}_${Date.now()}`
  const role = `${schema}_app`
  let fixtureCreated = false
  let afterQuery = async () => {}
  const audit = { actorId: 'owner-a' }
  const payload = (sku, price = 10) => ({ name: sku, sku, price })
  const settle = promise => promise.then(value => ({ value }), error => ({ error }))

  // Wait for either a completed transaction or a lock observed by PostgreSQL.
  // No elapsed delay is treated as evidence that a writer was blocked.
  const observeWriter = async (operation, connection) => {
    let completed = false
    operation.then(() => { completed = true })
    for (let attempt = 0; attempt < 200; attempt++) {
      if (completed) return 'completed'
      const result = await admin.query('select cardinality(pg_blocking_pids($1)) > 0 as blocked', [connection.pid])
      if (result.rows[0].blocked) return 'blocked'
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('A operacao nao concluiu nem apresentou bloqueio observavel')
  }

  try {
    const identity = (await admin.query('select inet_server_addr()::text as address, inet_server_port() as port, current_database() as database, current_user as role')).rows[0]
    assert.deepEqual(identity, { address: '127.0.0.1/32', port: 55461, database: 'postgres', role: 'product_quota_test' })
    const expectedDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.tmp-product-quota-pg-20261209')
    assert.equal(path.resolve((await admin.query('show data_directory')).rows[0].data_directory).toLowerCase(), expectedDirectory.toLowerCase())
    await admin.query(`create schema ${schema}; create role ${role} nologin nosuperuser nobypassrls`)
    fixtureCreated = true
    await admin.query(`set search_path to ${schema};
      create table tenants (id text primary key, name text, billing_enforcement_exempt boolean default false);
      create table platform_plans (id text primary key, code text, name text, limits jsonb, features jsonb, active boolean);
      create table tenant_subscriptions (tenant_id text, plan_id text, status text, cancel_at_period_end boolean, current_period_end timestamptz, trial_ends_at timestamptz, grace_ends_at timestamptz);
      create table products (
        id bigserial primary key, tenant_id text not null, name text, subtitle text, sku text not null, category text, description text,
        printer_id bigint, printer text, price numeric, weight numeric, print_time text, layer_height numeric, infill numeric, dimensions text,
        print_file_name text, print_file_format text, print_file_hash text, print_file_size_bytes bigint, print_file_storage_key text,
        print_profile jsonb, compatibility jsonb, validation_status text, validation_message text, filament_id bigint, filament text, filament_color text,
        packaging_cost numeric, additional_materials_cost numeric, labor_cost numeric, energy_enabled boolean, marketplace_fee numeric,
        desired_margin numeric, cost numeric, profit numeric, margin numeric, cost_breakdown jsonb, status text, thumb text,
        created_at timestamptz default now(), updated_at timestamptz default now(), unique (tenant_id, sku)
      );
      create table financial_history (id bigserial primary key, tenant_id text, resource text, resource_id text, snapshot jsonb, source text, created_at timestamptz default now());
      create table operational_audit_events (id bigserial primary key, tenant_id text, action text, actor_type text, actor_id text, entity_type text, entity_id text, details jsonb, created_at timestamptz default now());
      insert into tenants (id, name) values ('tenant-a', 'A'), ('tenant-b', 'B');
      insert into platform_plans values ('free', 'free', 'FREE', '{"products":5}', '{}', true);
      insert into tenant_subscriptions (tenant_id, plan_id, status) values ('tenant-a', 'free', 'active'), ('tenant-b', 'free', 'active');
      grant usage on schema ${schema} to ${role};
      grant select, insert, update, delete on all tables in schema ${schema} to ${role};
      grant usage, select on all sequences in schema ${schema} to ${role}`)
    for (const table of ['tenants', 'tenant_subscriptions', 'products', 'financial_history', 'operational_audit_events']) {
      const column = table === 'tenants' ? 'id' : 'tenant_id'
      await admin.query(`alter table ${schema}.${table} enable row level security;
        alter table ${schema}.${table} force row level security;
        create policy tenant_scope on ${schema}.${table} using (${column} = current_setting('app.tenant_id', true)) with check (${column} = current_setting('app.tenant_id', true))`)
    }

    let nextConnection = null
    pool.connect = async () => {
      const client = await originalConnect()
      await client.query(`set role ${role}; set search_path to ${schema}; set statement_timeout to '5s'`)
      const identity = (await client.query('select rolsuper, rolbypassrls from pg_roles where rolname = current_user')).rows[0]
      assert.deepEqual(identity, { rolsuper: false, rolbypassrls: false })
      if (nextConnection) { nextConnection.resolve({ pid: client.processID }); nextConnection = null }
      return {
        async query(sql, params) {
          const result = await client.query(sql, params)
          await afterQuery(sql, params, result)
          return result
        },
        release() { client.release() }
      }
    }
    const reset = async (count = 5) => {
      afterQuery = async () => {}
      await admin.query(`truncate products, financial_history, operational_audit_events restart identity;
        insert into products (tenant_id, name, sku) select 'tenant-a', 'Existing', 'sku-' || i from generate_series(1, ${count}) i;
        insert into products (tenant_id, name, sku) values ('tenant-b', 'Other tenant', 'sku-1')`)
    }
    const countProducts = async () => Number((await admin.query("select count(*) from products where tenant_id = 'tenant-a'")).rows[0].count)
    const pauseLookup = sku => {
      const reached = deferred()
      const release = deferred()
      let paused = false
      afterQuery = async (sql, params) => {
        if (!paused && sql.startsWith('select id from products where') && params[1] === sku) {
          paused = true
          reached.resolve()
          await release.promise
        }
      }
      return { reached: reached.promise, release: release.resolve }
    }

    await t.test('exclusao e reposicao entre lookup e upsert nao criam um sexto produto', async () => {
      await reset()
      const paused = pauseLookup('sku-1')
      const upsert = settle(createProduct('tenant-a', payload('sku-1', 25), audit))
      await paused.reached
      const deleting = await originalConnect()
      let deletion
      let replacement
      try {
        await deleting.query(`set role ${role}; set search_path to ${schema}; set statement_timeout to '5s'; begin; select set_config('app.tenant_id', 'tenant-a', true)`)
        deletion = settle(deleting.query("delete from products where tenant_id = 'tenant-a' and sku = 'sku-1'").then(() => deleting.query('commit')))
        const deletionState = await observeWriter(deletion, { pid: deleting.processID })
        if (deletionState === 'completed') assert.equal((await deletion).error, undefined)
        const connected = deferred()
        nextConnection = connected
        replacement = settle(createProduct('tenant-a', payload('replacement'), audit))
        await observeWriter(replacement, await connected.promise)
      } finally { paused.release() }
      const [updated, deleted, replaced] = await Promise.all([upsert, deletion, replacement])
      deleting.release()
      assert.equal(updated.error, undefined)
      assert.equal(deleted.error, undefined)
      assert.equal(replaced.error, undefined)
      assert.equal(await countProducts(), 5, 'O upsert nao pode escapar da cota apos a exclusao do SKU observado')
      const actions = (await admin.query('select action from operational_audit_events order by id')).rows.map(row => row.action)
      assert.deepEqual(actions, ['products.updated', 'products.created'])
      assert.equal((await admin.query('select source from financial_history order by id')).rows[0].source, 'resource.update')
    })

    await t.test('duas gravacoes do mesmo SKU compartilham a ultima vaga e classificam criacao e atualizacao', async () => {
      await reset(4)
      const paused = pauseLookup('last-slot')
      const first = settle(createProduct('tenant-a', payload('last-slot', 20), audit))
      await paused.reached
      const connected = deferred()
      nextConnection = connected
      const second = settle(createProduct('tenant-a', payload('last-slot', 30), audit))
      try { await observeWriter(second, await connected.promise) }
      finally { paused.release() }
      const results = await Promise.all([first, second])
      for (const result of results) assert.equal(result.error, undefined)
      assert.equal(results[0].value.id, results[1].value.id)
      assert.equal(await countProducts(), 5)
      assert.deepEqual((await admin.query('select action from operational_audit_events order by id')).rows.map(row => row.action), ['products.created', 'products.updated'])
      assert.deepEqual((await admin.query('select source from financial_history order by id')).rows.map(row => row.source), ['resource.create', 'resource.update'])
      await assert.rejects(createProduct('tenant-a', payload('sixth'), audit), /maximo 5 products/)
      assert.equal(await countProducts(), 5)
    })

    await t.test('exclusao iniciada antes do lookup exige novamente cota e registra criacao', async () => {
      await reset()
      const deleting = await originalConnect()
      try {
        await deleting.query(`set role ${role}; set search_path to ${schema}; begin; select set_config('app.tenant_id', 'tenant-a', true)`)
        const deleted = await deleting.query("delete from products where tenant_id = 'tenant-a' and sku = 'sku-1' returning id")
        const connected = deferred()
        nextConnection = connected
        const upsert = settle(createProduct('tenant-a', payload('sku-1'), audit))
        await observeWriter(upsert, await connected.promise)
        await deleting.query('commit')
        const result = await upsert
        assert.equal(result.error, undefined)
        assert.notEqual(result.value.id, String(deleted.rows[0].id))
        assert.equal(await countProducts(), 5)
        assert.equal((await admin.query('select action from operational_audit_events')).rows[0].action, 'products.created')
        assert.equal((await admin.query('select source from financial_history')).rows[0].source, 'resource.create')
        assert.equal((await admin.query("select name from products where tenant_id = 'tenant-b' and sku = 'sku-1'")).rows[0].name, 'Other tenant')
      } finally {
        await deleting.query('rollback')
        deleting.release()
      }
    })
  } finally {
    pool.connect = originalConnect
    if (fixtureCreated) await admin.query(`drop schema ${schema} cascade; drop role ${role}`)
    admin.release()
    await pool.end()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.PLATFORM_SUPER_ADMIN_EMAILS = 'developer@example.com'
process.env.AUTH_SECRET = 'test-auth-secret-not-used-outside-tests'
process.env.DATA_ENCRYPTION_KEY = 'test-data-key-not-used-outside-tests'
process.env.WEBHOOK_SHARED_SECRET = 'test-webhook-secret-not-used-outside-tests'
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { assertTenantResourceLimit } = await import('../src/services/subscriptionEntitlements.js')

test('limite da empresa continua valendo para membro comum, mas não para administrador configurado', async () => {
  const calls = []
  const client = {
    query: async (sql, params) => {
      calls.push({ sql, params })
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] }
      if (sql.includes('from tenants tenant')) return { rows: [{ status: 'active', plan_code: 'free', limits: { products: 1 }, features: {} }] }
      if (sql.includes('count(*)')) return { rows: [{ count: 1 }] }
      throw new Error('Consulta inesperada')
    }
  }
  const developer = { platformRole: 'platform_super_admin', email: 'developer@example.com' }
  const member = { platformRole: '', email: 'member@example.com' }
  await assertTenantResourceLimit(client, 'tenant-a', 'products', { actor: developer })
  assert.equal(calls.length, 0)
  await assert.rejects(assertTenantResourceLimit(client, 'tenant-a', 'products', { actor: member }), /plano atual permite no maximo 1 products/)
  assert.deepEqual(calls.map(call => call.params[0]), ['subscription-limit:tenant-a:products', 'tenant-a', 'tenant-a'])
})

test('limite de cinco produtos permite a ultima vaga e bloqueia novas criacoes no limite ou acima', async () => {
  let count = 4
  const client = {
    query: async (sql) => {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] }
      if (sql.includes('from tenants tenant')) return { rows: [{ status: 'active', plan_code: 'free', limits: { products: 5 }, features: {} }] }
      if (sql.includes('count(*)')) return { rows: [{ count }] }
      throw new Error('Consulta inesperada')
    }
  }
  await assert.doesNotReject(assertTenantResourceLimit(client, 'tenant-a', 'products'))
  for (count of [5, 6]) {
    await assert.rejects(assertTenantResourceLimit(client, 'tenant-a', 'products'), /maximo 5 products/)
  }
})

test('cota mensal usa o mes da data da venda e nao o mes corrente', async () => {
  const counts = { '2025-01-15': 15, '2025-02-15': 14 }
  const client = { query: async (sql, params) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] }
    if (sql.includes('from tenants tenant')) return { rows: [{ status: 'active', plan_code: 'free', limits: { ordersMonthly: 15 }, features: {} }] }
    if (sql.includes('count(*)')) return { rows: [{ count: sql.includes('$2::date') ? counts[params[1]] : 0 }] }
    throw new Error('Consulta inesperada')
  } }
  await assert.rejects(assertTenantResourceLimit(client, 'tenant-a', 'ordersMonthly', { orderDate: '2025-01-15' }), /maximo 15/)
  await assert.doesNotReject(assertTenantResourceLimit(client, 'tenant-a', 'ordersMonthly', { orderDate: '2025-02-15' }))
})

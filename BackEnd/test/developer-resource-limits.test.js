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
  assert.deepEqual(calls.map(call => call.params[0]), ['tenant-a', 'tenant-a'])
})

import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { enqueueMarketplaceSaleForPrinting } = await import('../src/services/marketplaceQueue.js')

const integration = { tenant_id: 'tenant-a', id: 'integration-1', platform: 'mercado_livre' }
const sale = { id: 'sale-1', sku: 'SKU', productName: 'Produto', quantity: 1, status: 'paid' }

function fixture(plan) {
  const calls = []
  pool.connect = async () => ({
    release() {},
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (sql.includes('from tenants tenant')) return { rows: [plan] }
      if (sql.includes('from marketplace_product_links')) return { rows: [] }
      if (sql.includes('from sales_fulfillment_plans')) return { rows: [], rowCount: 0 }
      if (sql.includes('insert into operational_notifications')) return { rows: [{ id: 1 }], rowCount: 1 }
      if (/^(begin|commit|rollback|select set_config)/i.test(sql.trim())) return { rows: [] }
      throw new Error(`SQL inesperado: ${sql}`)
    }
  })
  return calls
}

test('FREE nao cria nova reserva de venda sincronizada', async () => {
  const calls = fixture({ status: 'active', plan_code: 'free', limits: {}, features: { marketplaces: false } })
  await enqueueMarketplaceSaleForPrinting(integration, sale)
  assert.equal(calls.some(({ sql }) => sql.includes('from marketplace_product_links')), false)
  assert.equal(calls.some(({ sql }) => sql.includes('insert into sales_fulfillment_plans')), false)
})

test('PRO continua elegivel e cancelamento FREE ainda procura a reserva existente', async () => {
  let calls = fixture({ status: 'active', plan_code: 'starter', limits: {}, features: { marketplaces: true } })
  await enqueueMarketplaceSaleForPrinting(integration, sale)
  assert.equal(calls.some(({ sql }) => sql.includes('from marketplace_product_links')), true)
  calls = fixture({ status: 'active', plan_code: 'free', limits: {}, features: { marketplaces: false } })
  await enqueueMarketplaceSaleForPrinting(integration, { ...sale, status: 'cancelled' })
  const release = calls.find(({ sql }) => sql.includes('from sales_fulfillment_plans'))
  assert.ok(release)
  assert.deepEqual(release.params, ['tenant-a', 'tracked_sale', 'sale-1'])
})

test('cancelamento sem SKU ainda libera reserva anterior mesmo quando venda requer revisao', async () => {
  const calls = fixture({ status: 'active', plan_code: 'free', features: { marketplaces: false } })
  await enqueueMarketplaceSaleForPrinting(integration, { id: 'sale-1', status: 'cancelled', requiresReview: true })
  assert.ok(calls.some(({ sql }) => sql.includes('from sales_fulfillment_plans')))
})

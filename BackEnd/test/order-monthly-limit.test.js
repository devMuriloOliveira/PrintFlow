import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { createResource, updateResource } = await import('../src/repositories/crudRepository.js')

function setup({ previousMonth = null, count = 15 } = {}) {
  const calls = []
  pool.connect = async () => ({
    release() {},
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (sql.includes('pg_advisory_xact_lock') || /^(begin|commit|rollback|select set_config)/i.test(sql.trim())) return { rows: [], rowCount: 0 }
      if (sql.includes("to_char(order_date, 'YYYY-MM')")) return previousMonth ? { rows: [{ id: 1, same_month: previousMonth === params[2].slice(0, 7) }], rowCount: 1 } : { rows: [], rowCount: 0 }
      if (sql.includes('from tenants tenant')) return { rows: [{ status: 'active', plan_code: 'free', limits: { ordersMonthly: 15 }, features: {} }], rowCount: 1 }
      if (sql.includes('count(*)::int as count from orders')) return { rows: [{ count }], rowCount: 1 }
      if (sql.includes('select * from orders')) return { rows: [{ id: 1 }], rowCount: 1 }
      if (sql.includes('update orders set') || sql.includes('insert into orders')) return { rows: [{ id: 1 }], rowCount: 1 }
      if (sql.includes('select id, product_id, quantity, product_name from orders')) return { rows: [{ id: 1, product_id: null }], rowCount: 1 }
      if (/^\s*select/i.test(sql)) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 1 }
    }
  })
  return calls
}

const order = date => ({ id: 'order-1', date, product: 'Peça', qty: 1, salesChannel: 'direct' })

test('criacao e mudanca de mes consultam cota do destino antes de gravar', async () => {
  for (const previousMonth of [null, '2025-01']) {
    const calls = setup({ previousMonth })
    const operation = previousMonth ? updateResource('tenant-a', 'orders', '1', order('2025-02-15')) : createResource('tenant-a', 'orders', order('2025-02-15'))
    await assert.rejects(operation, /maximo 15 ordersMonthly/)
    assert.ok(calls.some(call => call.sql.includes('count(*)::int as count from orders') && call.params[1] === '2025-02-15'))
    assert.equal(calls.some(call => /(?:insert into|update) orders/i.test(call.sql)), false)
  }
})

test('edicao no mesmo mes e permitida mesmo se ja ha quinze vendas', async () => {
  const calls = setup({ previousMonth: '2025-02' })
  await updateResource('tenant-a', 'orders', '1', order('2025-02-20'))
  assert.equal(calls.some(call => call.sql.includes('count(*)::int as count from orders')), false)
  assert.equal(calls.some(call => call.sql.includes('update orders set')), true)
})

test('data ausente ou invalida e rejeitada antes da gravacao', async () => {
  for (const date of ['', '2025-02-30']) {
    const calls = setup()
    await assert.rejects(createResource('tenant-a', 'orders', order(date)), /data valida/)
    assert.equal(calls.some(call => call.sql.includes('insert into orders')), false)
  }
})

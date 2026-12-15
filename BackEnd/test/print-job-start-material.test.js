import test from 'node:test'
import assert from 'node:assert/strict'

process.env.ALLOW_DEMO_TENANT = 'true'
process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { env } = await import('../src/config/env.js')
env.allowDemoTenant = true
const { handlePrintJobStartManual } = await import('../src/routes/printJobs.js')

test('inicio manual reverte antes de imprimir quando a reserva do lote continua sem saldo', async (t) => {
  const calls = []
  const client = {
    async query(sql, params = []) {
      calls.push({ sql: String(sql), params })
      if (sql === 'begin' || sql === 'rollback' || sql === 'commit' || sql.includes('set_config')) return { rowCount: 0, rows: [] }
      if (sql.includes('select fulfillment_plan_id, order_id from print_jobs')) return { rowCount: 1, rows: [{ fulfillment_plan_id: 12, order_id: 44 }] }
      if (sql.includes('from orders') && sql.includes('for update')) return { rowCount: 1, rows: [{ id: 44 }] }
      if (sql.includes('from sales_fulfillment_plans') && sql.includes('for update')) return { rowCount: 1, rows: [{ id: 12, status: 'awaiting_material' }] }
      if (sql.includes('from print_jobs') && sql.includes('for update')) return { rowCount: 1, rows: [{ product_id: 3, quantity: 2, fulfillment_plan_id: 12 }] }
      if (sql.includes('from print_job_material_reservations') && sql.includes('for update')) return { rowCount: 0, rows: [] }
      if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: 7, weight: 1, cost_breakdown: {} }] }
      if (sql.includes('from filaments') && sql.includes('for update')) return { rowCount: 1, rows: [{ id: 7, remaining_weight: 1 }] }
      if (sql.includes('sum(reserved_grams)')) return { rowCount: 1, rows: [{ grams: 0 }] }
      throw new Error(`SQL inesperado: ${sql}`)
    },
    release() {}
  }
  t.mock.method(pool, 'connect', async () => client)

  await assert.rejects(
    handlePrintJobStartManual({ headers: {} }, {}, 'job-9'),
    (error) => error.code === 'PRODUCTION_MATERIAL_INSUFFICIENT' && error.statusCode === 409
  )
  assert.equal(calls.some(({ sql }) => sql.includes("set status = 'printing'")), false)
  assert.equal(calls.some(({ sql }) => sql.includes('insert into agent_commands')), false)
  assert.equal(calls.some(({ sql }) => sql === 'rollback'), true)
  assert.equal(calls.some(({ sql }) => sql === 'commit'), false)
})

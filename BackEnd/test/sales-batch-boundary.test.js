import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { createSalesFulfillmentPlan } = await import('../src/services/salesFulfillment.js')
const { pool, withTenant } = await import('../src/db/pool.js')

test('lote de 1200 reserva material para as 1200 unidades declaradas', async () => {
  const calls = []
  const client = { async query(sql, params = []) {
    calls.push({ sql, params })
    if (sql.includes('from sales_fulfillment_plans')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products p')) return { rowCount: 1, rows: [{ id: 4, name: 'Kit', printer_id: 2, quantity: 0, reserved_quantity: 0, cost_breakdown: { unitsPerRun: 1200 } }] }
    if (sql.includes('insert into sales_fulfillment_plans')) return { rowCount: 1, rows: [{ id: 9, reserved_quantity: 0, production_quantity: 1200, status: 'partial_production' }] }
    if (sql.includes('max(priority)')) return { rowCount: 1, rows: [{ next_priority: 1 }] }
    if (sql.includes('insert into print_jobs')) return { rowCount: 1, rows: [{ id: 41 }] }
    if (sql.includes('from print_job_material_reservations') && sql.includes('sum(')) return { rowCount: 1, rows: [{ grams: 0 }] }
    if (sql.includes('from print_job_material_reservations')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: 3, weight: 1, cost_breakdown: {} }] }
    if (sql.includes('from filaments')) return { rowCount: 1, rows: [{ id: 3, remaining_weight: 2000 }] }
    if (sql.includes('insert into print_job_material_reservations')) return { rowCount: 1, rows: [{ id: 1, status: 'active' }] }
    throw new Error(`SQL inesperado: ${sql}`)
  } }
  await createSalesFulfillmentPlan({ client, tenantId: 'tenant-a', sourceType: 'order', sourceId: 10, productId: 4, requestedQuantity: 1200 })
  const reservation = calls.find(call => call.sql.includes('insert into print_job_material_reservations'))
  assert.deepEqual(reservation.params, ['tenant-a', 41, '3', 1200])
  assert.equal(calls.filter(call => call.sql.includes('insert into print_jobs')).length, 1)
})

test('rendimento fora do limite envia aviso sem criar plano, reservar estoque ou gerar job', async () => {
  for (const sourceType of ['order', 'tracked_sale']) {
    const calls = []
    const client = { async query(sql, params = []) {
      calls.push({ sql, params })
      if (/^(savepoint|release savepoint|rollback to savepoint)/i.test(sql.trim())) return { rowCount: 0, rows: [] }
      if (sql.includes('from sales_fulfillment_plans')) return { rowCount: 0, rows: [] }
      if (sql.includes('from products p')) return { rowCount: 1, rows: [{ id: 4, name: 'Kit', printer_id: 2, quantity: 2, reserved_quantity: 0, cost_breakdown: { unitsPerRun: 2147483648 } }] }
      if (sql.includes('insert into operational_notifications')) return { rowCount: 1, rows: [{ id: 1 }] }
      throw new Error(`SQL inesperado: ${sql}`)
    } }
    const result = await createSalesFulfillmentPlan({ client, tenantId: 'tenant-a', sourceType, sourceId: 10, productId: 4, requestedQuantity: 5 })
    assert.equal(result.exception, 'invalid_batch_size')
    const notice = calls.find(call => call.sql.includes('insert into operational_notifications'))
    assert.equal(notice.params[2], 'production.invalid_batch_size')
    assert.equal(notice.params[0], 'tenant-a')
    assert.equal(calls.some(call => /insert into (product_inventory|sales_fulfillment_plans|print_jobs)/.test(call.sql)), false)
  }
})

test('reprocessamento depois de corrigir o rendimento consegue criar o plano pendente', async () => {
  let unitsPerRun = 2147483648
  const calls = []
  const client = { async query(sql, params = []) {
    calls.push({ sql, params })
    if (/^(savepoint|release savepoint|rollback to savepoint)/i.test(sql.trim())) return { rowCount: 0, rows: [] }
    if (sql.includes('from sales_fulfillment_plans')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products p')) return { rowCount: 1, rows: [{ id: 4, name: 'Kit', printer_id: 2, quantity: 0, reserved_quantity: 0, cost_breakdown: { unitsPerRun } }] }
    if (sql.includes('insert into operational_notifications')) return { rowCount: 1, rows: [{ id: 1 }] }
    if (sql.includes('insert into sales_fulfillment_plans')) return { rowCount: 1, rows: [{ id: 9, reserved_quantity: 0, production_quantity: 2, status: 'partial_production' }] }
    if (sql.includes('max(priority)')) return { rowCount: 1, rows: [{ next_priority: 1 }] }
    if (sql.includes('insert into print_jobs')) return { rowCount: 1, rows: [{ id: 41 }] }
    if (sql.includes('from print_job_material_reservations')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: null, weight: 0, cost_breakdown: {} }] }
    throw new Error(`SQL inesperado: ${sql}`)
  } }
  const args = { client, tenantId: 'tenant-a', sourceType: 'tracked_sale', sourceId: 10, productId: 4, requestedQuantity: 2 }
  assert.equal((await createSalesFulfillmentPlan(args)).exception, 'invalid_batch_size')
  unitsPerRun = 2
  const result = await createSalesFulfillmentPlan(args)
  assert.equal(result.runsRequired, 1)
  assert.equal(result.productionJobId, 41)
  assert.equal(calls.filter(call => call.sql.includes('insert into sales_fulfillment_plans')).length, 1)
})

test('falha SQL de reserva nao e tratada como simples falta de material', async (t) => {
  const calls = []
  const sqlError = Object.assign(new Error('falha simulada na reserva'), { code: '22003' })
  const client = { async query(sql, params = []) {
    calls.push({ sql, params })
    if (sql === 'begin' || sql === 'rollback' || sql.includes('set_config')) return { rowCount: 0, rows: [] }
    if (sql.includes('from sales_fulfillment_plans')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products p')) return { rowCount: 1, rows: [{ id: 4, name: 'Kit', printer_id: 2, quantity: 0, reserved_quantity: 0, cost_breakdown: { unitsPerRun: 2 } }] }
    if (sql.includes('insert into sales_fulfillment_plans')) return { rowCount: 1, rows: [{ id: 9, status: 'partial_production' }] }
    if (sql.includes('max(priority)')) return { rowCount: 1, rows: [{ next_priority: 1 }] }
    if (sql.includes('insert into print_jobs')) return { rowCount: 1, rows: [{ id: 41 }] }
    if (sql.includes('from print_job_material_reservations') && sql.includes('sum(')) return { rowCount: 1, rows: [{ grams: 0 }] }
    if (sql.includes('from print_job_material_reservations')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: 3, weight: 1, cost_breakdown: {} }] }
    if (sql.includes('from filaments')) return { rowCount: 1, rows: [{ id: 3, remaining_weight: 2000 }] }
    if (sql.includes('insert into print_job_material_reservations')) throw sqlError
    if (sql.includes("set status = 'awaiting_material'")) return { rowCount: 1, rows: [] }
    throw new Error(`SQL inesperado: ${sql}`)
  }, release() {} }
  t.mock.method(pool, 'connect', async () => client)
  await assert.rejects(withTenant('tenant-a', scopedClient => createSalesFulfillmentPlan({ client: scopedClient, tenantId: 'tenant-a', sourceType: 'order', sourceId: 10, productId: 4, requestedQuantity: 2 })), error => error === sqlError)
  assert.equal(calls.some(call => call.sql.includes("set status = 'awaiting_material'")), false)
  assert.equal(calls.some(call => call.sql === 'rollback'), true)
  assert.equal(calls.some(call => call.sql === 'commit'), false)
})

test('estoque insuficiente continua deixando plano aguardando material', async () => {
  const calls = []
  const client = { async query(sql, params = []) {
    calls.push({ sql, params })
    if (sql.includes('from sales_fulfillment_plans')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products p')) return { rowCount: 1, rows: [{ id: 4, name: 'Kit', printer_id: 2, quantity: 0, reserved_quantity: 0, cost_breakdown: { unitsPerRun: 2 } }] }
    if (sql.includes('insert into sales_fulfillment_plans')) return { rowCount: 1, rows: [{ id: 9, status: 'partial_production' }] }
    if (sql.includes('max(priority)')) return { rowCount: 1, rows: [{ next_priority: 1 }] }
    if (sql.includes('insert into print_jobs')) return { rowCount: 1, rows: [{ id: 41 }] }
    if (sql.includes('from print_job_material_reservations') && sql.includes('sum(')) return { rowCount: 1, rows: [{ grams: 0 }] }
    if (sql.includes('from print_job_material_reservations')) return { rowCount: 0, rows: [] }
    if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: 3, weight: 1, cost_breakdown: {} }] }
    if (sql.includes('from filaments')) return { rowCount: 1, rows: [{ id: 3, remaining_weight: 1 }] }
    if (sql.includes("set status = 'awaiting_material'")) return { rowCount: 1, rows: [] }
    throw new Error(`SQL inesperado: ${sql}`)
  } }
  const result = await createSalesFulfillmentPlan({ client, tenantId: 'tenant-a', sourceType: 'order', sourceId: 10, productId: 4, requestedQuantity: 2 })
  assert.equal(result.productionJobId, 41)
  assert.equal(calls.filter(call => call.sql.includes("set status = 'awaiting_material'")).length, 1)
  assert.equal(calls.some(call => call.sql.includes('insert into print_job_material_reservations')), false)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ensureFulfillmentPrintJobMaterial,
  reserveProductionMaterial,
  reconcilePendingProductionMaterial
} from '../src/services/productionInventory.js'

test('reserva de producao considera somente compromissos do mesmo tenant', async () => {
  const calls = []
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params })
      if (sql.includes('from print_job_material_reservations') && sql.includes('for update')) return { rowCount: 0, rows: [] }
      if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: 7, weight: 20, cost_breakdown: {} }] }
      if (sql.includes('from filaments') && sql.includes('for update')) return { rowCount: 1, rows: [{ id: 7, remaining_weight: 100 }] }
      if (sql.includes('sum(reserved_grams)')) return { rowCount: 1, rows: [{ grams: 50 }] }
      if (sql.includes('insert into print_job_material_reservations')) return { rowCount: 1, rows: [{ id: 1, filament_id: 7, reserved_grams: 40, status: 'active' }] }
      throw new Error(`SQL inesperado: ${sql}`)
    }
  }
  const result = await reserveProductionMaterial({ client, tenantId: 'tenant-a', printJobId: 9, productId: 3, quantity: 2 })
  assert.equal(result.reserved, true)
  assert.ok(calls.every((call) => !call.params.length || call.params[0] === 'tenant-a'))
})

test('reconciliacao recusa uma reserva pendente de outro tenant', async () => {
  const client = {
    async query(sql, params = []) {
      assert.equal(params[0], 'tenant-a')
      if (sql.includes('from print_job_material_reservations') && sql.includes('for update')) return { rowCount: 0, rows: [] }
      throw new Error(`SQL inesperado: ${sql}`)
    }
  }
  const result = await reconcilePendingProductionMaterial({ client, tenantId: 'tenant-a', printJobId: 99 })
  assert.deepEqual(result, { reconciled: false, reason: 'not_pending' })
})

test('inicio de lote fulfillment bloqueia sem saldo e reserva apos reposicao', async () => {
  const state = { remaining: 1, reservation: null, planStatus: 'awaiting_material', inserts: 0, lockOrder: [] }
  const client = {
    async query(sql, params = []) {
      if (sql.includes('select fulfillment_plan_id, order_id from print_jobs')) return { rowCount: 1, rows: [{ fulfillment_plan_id: 12, order_id: 44 }] }
      if (sql.includes('from orders') && sql.includes('for update')) { state.lockOrder.push('order'); return { rowCount: 1, rows: [{ id: 44 }] } }
      if (sql.includes('from sales_fulfillment_plans') && sql.includes('for update')) { state.lockOrder.push('plan'); return { rowCount: 1, rows: [{ id: 12, status: state.planStatus }] } }
      if (sql.includes('from print_jobs') && sql.includes('for update')) return { rowCount: 1, rows: [{ product_id: 3, quantity: 2, fulfillment_plan_id: 12 }] }
      if (sql.includes('from print_job_material_reservations') && sql.includes('for update')) {
        return state.reservation ? { rowCount: 1, rows: [state.reservation] } : { rowCount: 0, rows: [] }
      }
      if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: 7, weight: 1, cost_breakdown: {} }] }
      if (sql.includes('from filaments') && sql.includes('for update')) return { rowCount: 1, rows: [{ id: 7, remaining_weight: state.remaining }] }
      if (sql.includes('sum(reserved_grams)')) return { rowCount: 1, rows: [{ grams: 0 }] }
      if (sql.includes('insert into print_job_material_reservations')) {
        state.inserts += 1
        state.reservation = { id: 20, filament_id: 7, reserved_grams: params[3], consumed_grams: 0, status: 'active' }
        return { rowCount: 1, rows: [state.reservation] }
      }
      if (sql.includes('update sales_fulfillment_plans')) {
        state.planStatus = 'partial_production'
        return { rowCount: 1, rows: [] }
      }
      throw new Error(`SQL inesperado: ${sql}`)
    }
  }

  await assert.rejects(
    ensureFulfillmentPrintJobMaterial({ client, tenantId: 'tenant-a', printJobId: 9 }),
    (error) => error.code === 'PRODUCTION_MATERIAL_INSUFFICIENT' && error.statusCode === 409
  )
  assert.deepEqual(state.lockOrder, ['order', 'plan'])
  assert.equal(state.inserts, 0)
  assert.equal(state.planStatus, 'awaiting_material')

  state.remaining = 4
  const recovered = await ensureFulfillmentPrintJobMaterial({ client, tenantId: 'tenant-a', printJobId: 9 })
  assert.equal(recovered.reserved, true)
  assert.equal(state.inserts, 1)
  assert.equal(state.planStatus, 'partial_production')

  const repeated = await ensureFulfillmentPrintJobMaterial({ client, tenantId: 'tenant-a', printJobId: 9 })
  assert.equal(repeated.reserved, true)
  assert.equal(state.inserts, 1)
})

test('inicio de lote sem receita mantem a compatibilidade existente', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('select fulfillment_plan_id, order_id from print_jobs')) return { rowCount: 1, rows: [{ fulfillment_plan_id: 12, order_id: 44 }] }
      if (sql.includes('from orders') && sql.includes('for update')) return { rowCount: 1, rows: [{ id: 44 }] }
      if (sql.includes('from sales_fulfillment_plans') && sql.includes('for update')) return { rowCount: 1, rows: [{ id: 12, status: 'partial_production' }] }
      if (sql.includes('from print_jobs') && sql.includes('for update')) return { rowCount: 1, rows: [{ product_id: 3, quantity: 2, fulfillment_plan_id: 12 }] }
      if (sql.includes('from print_job_material_reservations') && sql.includes('for update')) return { rowCount: 0, rows: [] }
      if (sql.includes('from products where')) return { rowCount: 1, rows: [{ filament_id: null, weight: 0, cost_breakdown: {} }] }
      throw new Error(`SQL inesperado: ${sql}`)
    }
  }
  const result = await ensureFulfillmentPrintJobMaterial({ client, tenantId: 'tenant-a', printJobId: 9 })
  assert.deepEqual(result, { reserved: false, reason: 'recipe_missing' })
})

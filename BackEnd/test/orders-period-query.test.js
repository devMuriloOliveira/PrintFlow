import assert from 'node:assert/strict'
import test from 'node:test'
import { loadOrdersPageWithClient, loadOrdersSummaryWithClient, normalizeOrdersPeriod } from '../src/repositories/appDataRepository.js'

test('vendas exige periodo completo e normaliza meses sem alterar o contrato legado', async () => {
  assert.equal(normalizeOrdersPeriod(), null)
  assert.deepEqual(normalizeOrdersPeriod({ year: '2026', months: '11,1,3' }), { year: 2026, month: 1, months: [1, 3, 11] })
  assert.deepEqual(normalizeOrdersPeriod({ year: '0001', months: '1' }), { year: 1, month: 1, months: [1] })
  assert.deepEqual(normalizeOrdersPeriod({ year: 1, months: [1] }), { year: 1, month: 1, months: [1] })
  let queried = false
  const client = { query: async () => { queried = true; return { rows: [] } } }
  for (const options of [{ year: '2026' }, { months: '1' }, { year: '2026', months: '1,1' }, { year: '2026', months: '1);select 1' }, { year: '0000', months: '1' }, { year: '9999', months: '1' }]) {
    await assert.rejects(loadOrdersPageWithClient(client, 'tenant-a', options), /invalido/)
    await assert.rejects(loadOrdersSummaryWithClient(client, 'tenant-a', options), /invalido/)
  }
  assert.equal(queried, false)
})

test('consulta paginada parametriza periodo em pedidos e integracoes antes da paginacao', async () => {
  const calls = []
  const client = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [{ id: 3, external_id: 'pedido-a', qty: 2, gross: '100', marketplace_order: false, total_count: 4 }] } } }
  const page = await loadOrdersPageWithClient(client, 'tenant-a', { year: 2026, months: [11, 1], limit: 2, offset: 1, from: '2026-01-01', to: '2026-11-30', clientId: 'client-a', salesChannel: 'direct', search: "produto'" })
  assert.equal(page.total, 4)
  assert.equal(page.items[0].id, 'pedido-a')
  assert.equal(page.items[0].gross, 100)
  assert.deepEqual(calls[0].params, ['tenant-a', null, 'direct', "%produto'%", '2026-01-01', '2026-11-30', 2, 1, 'client-a', '2026-01-01', '2027-01-01', [1, 11]])
  assert.equal(calls[0].sql.includes("produto'"), false)
  const [ordersSql, trackedSql] = calls[0].sql.split('union all')
  assert.match(ordersSql, /where o\.tenant_id = \$1\s+and \(\$10::date is null or \(o\.order_date >= \$10::date/)
  assert.match(ordersSql, /extract\(month from o\.order_date\)::int = any\(\$12::int\[\]\)/)
  assert.match(trackedSql, /where s\.tenant_id = \$1\s+and \(\$10::date is null or \(s\.sold_at >= \(\$10::date::timestamp at time zone 'UTC'\)/)
  assert.match(trackedSql, /extract\(month from s\.sold_at at time zone 'UTC'\)::int = any\(\$12::int\[\]\)/)
  await loadOrdersPageWithClient(client, 'tenant-a', { from: '2026-01-02', to: '2026-01-02' })
  assert.deepEqual(calls[1].params.slice(9), [null, null, null])
  assert.deepEqual(calls[1].params.slice(4, 6), ['2026-01-02', '2026-01-02'])
})

test('resumo parametriza meses e ano nos dois ramos e agrupa timestamps em UTC com periodo', async () => {
  const calls = []
  const client = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [{ order_count: 2, gross: '300', cancelled_count: 1, daily: [{ key: '2026-03-01', gross: '300', orders: 2 }], product_options: ['Produto A'] }] } } }
  const summary = await loadOrdersSummaryWithClient(client, 'tenant-a', { year: '2026', months: '3,1' })
  assert.equal(summary.orderCount, 2)
  assert.equal(summary.gross, 300)
  assert.equal(summary.daily[0].orders, 2)
  assert.deepEqual(summary.options.products, ['Produto A'])
  assert.deepEqual(calls[0].params, ['tenant-a', '2026-01-01', '2027-01-01', [1, 3]])
  const [ordersSql, trackedSql] = calls[0].sql.split('union all')
  assert.match(ordersSql, /where o\.tenant_id = \$1\s+and \(\$2::date is null or \(o\.order_date >= \$2::date/)
  assert.match(ordersSql, /extract\(month from o\.order_date\)::int = any\(\$4::int\[\]\)/)
  assert.match(trackedSql, /where s\.tenant_id = \$1\s+and \(\$2::date is null or \(s\.sold_at >= \(\$2::date::timestamp at time zone 'UTC'\)/)
  assert.match(trackedSql, /extract\(month from s\.sold_at at time zone 'UTC'\)::int = any\(\$4::int\[\]\)/)
  assert.match(calls[0].sql, /to_char\(sold_at at time zone 'UTC', 'YYYY-MM-DD'\)/)
  await loadOrdersSummaryWithClient(client, 'tenant-a')
  assert.deepEqual(calls[1].params, ['tenant-a', null, null, null])
  assert.match(calls[1].sql, /to_char\(sold_at, 'YYYY-MM-DD'\)/)
})

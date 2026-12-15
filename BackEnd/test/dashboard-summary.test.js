import assert from 'node:assert/strict'
import test from 'node:test'
import { buildDashboardSummary, emptyDashboardSummary, loadDashboardSummaryWithClient, normalizeDashboardPeriod } from '../src/repositories/dashboardRepository.js'

test('resumo do dashboard preserva totais, series e exclusao de cancelados', () => {
  const summary = buildDashboardSummary({
    products: [
      { id: '1', name: 'Produto A', sku: 'A', thumb: 'box', cost: 10, margin: 40 },
      { id: '2', name: 'Produto B', sku: 'B', thumb: 'vase', cost: 5, margin: 30 }
    ],
    orders: [
      { dbId: '10', id: 'PED-10', productId: '1', product: 'Produto A', qty: 2, gross: 100, net: 88, profit: 30, fee: 5, shipping: 7, status: 'Producao', date: '15/01/2026' },
      { dbId: '11', id: 'PED-11', productId: '2', product: 'Produto B', qty: 3, gross: 60, net: 55, profit: 15, fee: 2, shipping: 3, status: 'Pendente', date: '2026-02-10' },
      { dbId: '12', id: 'PED-12', productId: '1', product: 'Produto A', qty: 9, gross: 900, net: 800, profit: 300, fee: 50, shipping: 20, status: 'Cancelado', date: '20/02/2026' },
      { dbId: 'marketplace:50', id: 'ML-50', product: 'Sem cadastro', qty: 0, gross: 0, net: 0, profit: 0, fee: 0, shipping: 0, status: 'Producao', date: '20/02/2026' }
    ],
    expenses: [
      { category: 'Energia', value: 20, date: '03/01/2026' },
      { category: 'Insumos', value: 30, date: '2026-02-04' }
    ],
    filaments: [{ id: '1', name: 'PLA', remaining: 120 }, { id: '2', name: 'PETG', remaining: 500, minStock: 300 }, { id: '3', name: 'ABS', remaining: 400, minStock: 500 }],
    printers: [{ id: '1', name: 'A1', code: 'A1', status: 'Disponivel' }, { id: '2', name: 'K1', code: 'K1', status: 'Manutenção' }, { id: '3', name: 'P1', code: 'P1', status: 'Offline' }],
    printJobs: [
      { id: 'job-1', orderId: '10', printerId: '1', status: 'printing', title: 'Produto A', agentLastStatus: { progress: 42 } },
      { id: 'job-2', orderId: 'other', printerId: '1', status: 'queued', title: 'Fila' },
      { id: 'job-3', trackedSaleId: '50', printerId: '1', status: 'completed', title: 'Marketplace' }
    ],
    settings: { name: 'Empresa', email: 'contato@example.test', preferences: { onboardingPrinterMode: 'agent' } },
    marketplaceIntegrations: [{ connectionName: 'Loja ML', status: 'error', lastError: 'timeout' }],
    goals: [{ id: '1', name: 'Meta', current: 100, target: 200, color: '#fff', icon: 'target', status: 'Ativa' }]
  }, { year: 2026, month: 1 })

  assert.deepEqual(summary.totals, {
    revenue: 100, netRevenue: 88, profit: 30, fees: 5, shipping: 7, manualExpenses: 20,
    recipeCost: 20, expenseTotal: 52, orderCount: 1, ticket: 100, margin: 30
  })
  assert.equal(summary.monthlyRevenue[0], 100)
  assert.equal(summary.monthlyRevenue[1], 60)
  assert.equal(summary.monthlyOrders[0], 2)
  assert.equal(summary.monthlyOrders[1], 4)
  assert.equal(summary.monthlyExpenses[0], 20)
  assert.equal(summary.monthlyExpenses[1], 30)
  assert.deepEqual(summary.monthlyExpenseTotal.slice(0, 2), [52, 50])
  assert.deepEqual(summary.monthlyProfit.slice(0, 2), [30, 15])
  assert.deepEqual(summary.monthlyOrderCount.slice(0, 2), [1, 2])
  assert.deepEqual(summary.monthlyTicket.slice(0, 2), [100, 30])
  assert.deepEqual(summary.orderStages, { awaiting: 1, production: 2, shipping: 0, completed: 0 })
  assert.equal(summary.productPerformance[0].name, 'Produto A')
  assert.equal(summary.productPerformance[0].sales, 2)
  assert.equal(summary.productPerformance[0].orderProfit, 30)
  assert.deepEqual(summary.jobCounts, { active: 1, queued: 1, occupiedPrinters: 1 })
  assert.equal(summary.queuePrinters[0].progress, 42)
  assert.deepEqual(summary.maintenancePrinters, [{ name: 'K1' }])
  assert.deepEqual(summary.offlinePrinters, [{ name: 'P1' }])
  assert.deepEqual(summary.integrationErrors, [{ name: 'Loja ML' }])
  assert.deepEqual(summary.lowStockItems, [{ id: '1', name: 'PLA', remaining: 120, minStock: 300 }, { id: '3', name: 'ABS', remaining: 400, minStock: 500 }])
  assert.deepEqual(summary.pendingOrders, [])
  assert.deepEqual(summary.onboarding, { companyConfigured: true, productCount: 2, printerMode: 'agent' })
  assert.equal(summary.expenseSegments.reduce((total, item) => total + item.value, 0), 100)
})

test('resumo identifica pedido em producao sem fila e retorna forma vazia estavel', () => {
  const summary = buildDashboardSummary({
    products: [], expenses: [], filaments: [], printers: [], printJobs: [], goals: [],
    orders: [{ dbId: '21', id: 'PED-21', product: 'Sem produto', qty: 1, gross: 0, net: 0, profit: 0, fee: 0, shipping: 0, status: 'Embalando', date: '01/03/2026' }]
  })
  assert.deepEqual(summary.pendingOrders, [{ id: 'PED-21' }])
  assert.equal(summary.orderStages.production, 1)
  assert.deepEqual(buildDashboardSummary(), emptyDashboardSummary())
})

test('alerta de estoque usa mínimo configurado por filamento e inclui igualdade', () => {
  const summary = buildDashboardSummary({
    filaments: [
      { id: 'at-minimum', name: 'PLA', remaining: 250, minStock: 250 },
      { id: 'under-custom', name: 'ABS', remaining: 400, minStock: 500 },
      { id: 'above-custom', name: 'PETG', remaining: 400, minStock: 300 }
    ]
  })

  assert.deepEqual(summary.lowStockItems, [
    { id: 'at-minimum', name: 'PLA', remaining: 250, minStock: 250 },
    { id: 'under-custom', name: 'ABS', remaining: 400, minStock: 500 }
  ])
})

test('fila informa estado da impressora e nao transforma progresso ausente em zero', () => {
  const summary = buildDashboardSummary({
    printers: [{ id: '1', name: 'A', status: 'Manutenção', agentPrinterStatus: 'offline' }],
    printJobs: [{ printerId: '1', status: 'printing', title: 'Peça' }]
  })
  assert.equal(summary.queuePrinters[0].status, 'Manutenção')
  assert.equal(summary.queuePrinters[0].agentStatus, 'offline')
  assert.equal(summary.queuePrinters[0].progress, null)
})

test('consultas agregadas usam parametro de tenant e mapeiam somente o contrato resumido', async () => {
  const calls = []
  const rows = [
    {
      sales_totals: { revenue: 100, netRevenue: 90, profit: 30, fees: 5, shipping: 5, recipeCost: 20, orderCount: 2 },
      manual_expenses: 10,
      monthly_sales: [{ month: 1, revenue: 100, orders: 3, count: 2, profit: 30, costs: 30 }],
      monthly_expenses: [{ month: 1, value: 10 }],
      expense_categories: [{ label: 'Energia', total: 10 }],
      product_performance: [{ id: 1, name: 'Produto', sku: 'P', thumb: 'box', margin: 30, sales: 2, orderProfit: 30 }],
      goals: [], stage_counts: { Novo: 1, Producao: 1 }, pending_orders: [{ id: 'PED-1' }], low_stock_items: [{ id: 1, name: 'PLA', remaining: 100, minStock: 250 }], overdue_orders: [{ id: 'PED-2' }], integration_errors: [{ name: 'Mercado Livre' }],
      product_count: 1, onboarding: { companyConfigured: true, printerMode: 'manual' }
    },
    {
      job_counts: { active: 1, queued: 2, occupiedPrinters: 1 }, printer_count: 2,
      queue_printers: [{ id: 1, name: 'A1', code: 'A1', queued: 2, activeJob: { title: 'Job', productName: 'Produto', agentLastStatus: { progress: 50 } } }],
      maintenance_printers: [], offline_printers: [{ name: 'A1' }]
    }
  ]
  const client = {
    query: async (sql, params) => {
      calls.push({ sql, params })
      return { rows: [rows[calls.length - 1]] }
    }
  }

  const summary = await loadDashboardSummaryWithClient(client, 'tenant-a', { year: 2026, month: 12 })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map((call) => call.params), [['tenant-a', '2026-01-01', '2027-01-01', [12]], ['tenant-a']])
  assert.ok(calls.every((call) => call.sql.includes('$1')))
  assert.equal(summary.totals.expenseTotal, 40)
  assert.equal(summary.monthlyRevenue[0], 100)
  assert.equal(summary.monthlyExpenseTotal[0], 40)
  assert.equal(summary.monthlyProfit[0], 30)
  assert.equal(summary.monthlyOrderCount[0], 2)
  assert.equal(summary.monthlyTicket[0], 50)
  assert.deepEqual(summary.orderStages, { awaiting: 1, production: 1, shipping: 0, completed: 0 })
  assert.equal(summary.queuePrinters[0].progress, 50)
  assert.deepEqual(summary.lowStockItems, [{ id: '1', name: 'PLA', remaining: 100, minStock: 250 }])
  assert.deepEqual(summary.offlinePrinters, [{ name: 'A1' }])
  assert.deepEqual(summary.overdueOrders, [{ id: 'PED-2' }])
  assert.deepEqual(summary.integrationErrors, [{ name: 'Mercado Livre' }])
  assert.deepEqual(summary.onboarding, { companyConfigured: true, productCount: 1, printerMode: 'manual' })
  assert.equal(summary.orders, undefined)
})

test('mes financeiro e graficos anuais separam anos e preservam metas e operacao atual', () => {
  const data = {
    products: [{ id: 'p', name: 'Produto', cost: 4 }],
    orders: [
      { id: 'old', product: 'Produto', qty: 10, gross: 1000, profit: 500, date: '2025-01-15', status: 'Producao' },
      { id: 'jan', product: 'Produto', qty: 2, gross: 100, profit: 20, date: '01/01/2026', status: 'Novo' },
      { id: 'feb', product: 'Produto', qty: 3, gross: 200, profit: 30, date: '2026-02-01', status: 'Pendente' },
      { id: 'cancel', product: 'Produto', qty: 2, gross: 900, profit: 99, date: '2026-01-20', status: 'Cancelado' }
    ],
    expenses: [
      { category: 'Antiga', value: 999, date: '2025-01-15' },
      { category: 'Energia', value: 10, date: '2026-01-01' },
      { category: 'Material', value: 20, date: '01/02/2026' }
    ],
    goals: [{ id: 'goal', current: 1300, periodStart: '2025-01-01', periodEnd: '2026-12-31' }],
    printJobs: [{ id: 'job', printerId: 'printer', status: 'printing' }]
  }
  const january = buildDashboardSummary(data, { year: 2026, month: 1 })
  assert.deepEqual(january.period, { year: 2026, month: 1, months: [1] })
  assert.equal(january.totals.revenue, 100)
  assert.equal(january.totals.recipeCost, 8)
  assert.equal(january.totals.manualExpenses, 10)
  assert.equal(january.productPerformance[0].sales, 2)
  assert.deepEqual(january.expenseSegments.map((item) => item.label), ['Energia'])
  assert.deepEqual(january.monthlyRevenue.slice(0, 2), [100, 200])
  assert.deepEqual(january.monthlyExpenses.slice(0, 2), [10, 20])
  assert.equal(january.orderStages.production, 1)
  assert.equal(january.jobCounts.active, 1)
  assert.deepEqual(january.goals, data.goals)
  const emptyMonth = buildDashboardSummary(data, { year: 2026, month: 3 })
  assert.equal(emptyMonth.totals.revenue, 0)
  assert.equal(emptyMonth.productPerformance[0].sales, 0)
  assert.deepEqual(emptyMonth.monthlyRevenue, january.monthlyRevenue)
})

test('fronteiras UTC incluem inicio e excluem proximo mes e ano, com ano bissexto', () => {
  const data = {
    orders: [
      { gross: 1, date: '2025-12-31T23:59:59.999Z' },
      { gross: 2, date: '2026-01-01T00:00:00Z' },
      { gross: 4, date: '2026-01-31T23:59:59.999Z' },
      { gross: 8, date: '2026-01-31T23:00:00-03:00' },
      { gross: 16, date: '2026-12-31T23:59:59.999Z' },
      { gross: 32, date: '2027-01-01T00:00:00Z' }
    ]
  }
  const january = buildDashboardSummary(data, { year: 2026, month: 1 })
  assert.equal(january.totals.revenue, 6)
  assert.equal(january.monthlyRevenue[1], 8)
  assert.equal(january.monthlyRevenue[11], 16)
  const december = buildDashboardSummary(data, { year: 2026, month: 12 })
  assert.equal(december.totals.revenue, 16)
  const leap = buildDashboardSummary({ expenses: [
    { value: 3, date: '29/02/2024' }, { value: 7, date: '2024-03-01' }, { value: 9, date: '2024-02-30' }
  ] }, { year: 2024, month: 2 })
  assert.equal(leap.totals.manualExpenses, 3)
  assert.equal(leap.monthlyExpenses[2], 7)
})

test('periodo padrao usa calendario UTC e valida ano e mes antes de consultar', async () => {
  assert.deepEqual(normalizeDashboardPeriod({}, new Date('2026-12-31T23:30:00-03:00')), { year: 2027, month: 1, months: [1] })
  assert.deepEqual(normalizeDashboardPeriod({ year: '0001', month: '01' }), { year: 1, month: 1, months: [1] })
  assert.deepEqual(normalizeDashboardPeriod({ year: 9998, month: 12 }), { year: 9998, month: 12, months: [12] })
  for (const options of [{ year: '' }, { year: 0 }, { year: 9999 }, { year: '2026x' }, { year: '2e3' }, { month: '' }, { month: 0 }, { month: 13 }, { month: '1.5' }]) {
    let queried = false
    await assert.rejects(loadDashboardSummaryWithClient({ query: async () => { queried = true } }, 'tenant-a', options), /dashboard invalido/)
    assert.equal(queried, false)
  }
})

test('meses nao consecutivos somam indicadores sem incluir meses intermediarios ou outro ano', () => {
  const data = {
    products: [{ id: 'p', name: 'Produto', cost: 4 }],
    orders: [
      { product: 'Produto', qty: 2, gross: 100, profit: 20, date: '2026-01-01', status: 'Novo' },
      { product: 'Produto', qty: 3, gross: 200, profit: 30, date: '2026-02-01', status: 'Novo' },
      { product: 'Produto', qty: 4, gross: 300, profit: 40, date: '2026-03-31T23:59:59.999Z', status: 'Novo' },
      { product: 'Produto', qty: 5, gross: 500, profit: 50, date: '2026-11-30', status: 'Novo' },
      { product: 'Produto', qty: 6, gross: 900, profit: 90, date: '2025-11-30', status: 'Novo' },
      { product: 'Produto', qty: 7, gross: 800, profit: 80, date: '2026-03-15', status: 'Cancelado' }
    ],
    expenses: [
      { category: 'Energia', value: 10, date: '2026-01-01' },
      { category: 'Material', value: 20, date: '2026-02-01' },
      { category: 'Energia', value: 30, date: '2026-11-30' }
    ],
    goals: [{ id: 'g', current: 2000 }]
  }
  const summary = buildDashboardSummary(data, { year: 2026, months: '11,1,3' })
  assert.deepEqual(summary.period, { year: 2026, month: 1, months: [1, 3, 11] })
  assert.equal(summary.totals.revenue, 900)
  assert.equal(summary.totals.profit, 110)
  assert.equal(summary.totals.recipeCost, 44)
  assert.equal(summary.totals.orderCount, 3)
  assert.equal(summary.totals.ticket, 300)
  assert.equal(summary.totals.manualExpenses, 40)
  assert.deepEqual(summary.expenseSegments.map((item) => item.label), ['Energia'])
  assert.equal(summary.productPerformance[0].sales, 11)
  assert.equal(summary.monthlyRevenue[1], 200)
  assert.equal(summary.monthlyExpenses[1], 20)
  assert.equal(summary.orderStages.awaiting, 5)
  assert.deepEqual(summary.goals, data.goals)
  const entireYear = buildDashboardSummary(data, { year: 2026, months: Array.from({ length: 12 }, (_, i) => i + 1) })
  assert.equal(entireYear.totals.revenue, 1100)
})

test('lista de meses rejeita vazios, repeticoes, fracionarios e limites invalidos', () => {
  for (const months of ['', [], '1,', ',1', '1,,3', '1,1', '01,1', '0,1', '1,13', '1.5', '1e1', '1, 3', Array(13).fill(1)]) {
    assert.throws(() => normalizeDashboardPeriod({ year: 2026, months }), /Meses do dashboard invalidos/)
  }
})

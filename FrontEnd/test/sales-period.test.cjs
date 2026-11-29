const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

const plain = value => JSON.parse(JSON.stringify(value))
const settle = async () => { await Promise.resolve(); await vue.nextTick(); await Promise.resolve() }
const summary = count => ({ orderCount: count, daily: [], byStatus: [], byMarketplace: [], options: { marketplaces: [], products: [] } })

function salesPage() {
  const source = fs.readFileSync(path.join(__dirname, '../app/pages/vendas/index.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const expose = 'globalThis.page = { selectedPeriod, periodForm, validPeriod, applyPeriod, selectedOrderId, tablePage, tableOrders, tableTotal, tableLoading, tableError, ordersSummary, summaryLoading, summaryError, loadTableOrders, loadSummary, changeTablePage, search, status };'
  const javascript = ts.transpileModule(source + expose, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = []
  const mount = []
  const unmount = []
  const scope = vue.effectScope()
  const defer = (kind, params) => new Promise((resolve, reject) => calls.push({ kind, params: plain(params), resolve, reject }))
  const context = {
    ...vue, Date, setTimeout, clearTimeout,
    onMounted: callback => mount.push(callback), onBeforeUnmount: callback => unmount.push(callback),
    useAppData: () => ({
      products: vue.ref([]), printers: vue.ref([]), printJobs: vue.ref([]), clients: vue.ref([]),
      loadOrdersPage: params => defer('table', params), loadOrdersSummary: params => defer('summary', params)
    }),
    useAuth: () => ({ authHeaders: vue.ref({}) }), useSubscriptionAccess: () => ({ load: async () => {} }),
    useUi: () => ({ notify: () => {} }), useRouter: () => ({}),
    formatCurrency: value => String(value), formatNumber: value => String(value)
  }
  scope.run(() => vm.runInNewContext(javascript, context))
  return { page: context.page, calls, mount: () => mount.forEach(callback => callback()), dispose: () => { unmount.forEach(callback => callback()); scope.stop() } }
}

test('Vendas inicia no mês atual e mantém a consulta diária independente', async () => {
  const harness = salesPage()
  try {
    harness.mount()
    const now = new Date()
    const period = { year: now.getFullYear(), months: String(now.getMonth() + 1) }
    assert.deepEqual(harness.calls.find(call => call.kind === 'summary').params, period)
    assert.deepEqual(harness.calls.find(call => call.params.year).params, { ...period, limit: 25, offset: 0 })
    const daily = harness.calls.find(call => call.params.salesChannel === 'direct')
    assert.equal(daily.params.from, daily.params.to)
    assert.equal(daily.params.year, undefined)
    assert.equal(daily.params.months, undefined)
    for (const call of harness.calls) call.resolve(call.kind === 'summary' ? summary(1) : { items: [], total: 0 })
    await settle()
  } finally { harness.dispose() }
})

test('rascunho só consulta ao salvar e aplica meses não consecutivos à tabela e ao resumo', async () => {
  const harness = salesPage()
  try {
    const page = harness.page
    page.periodForm.year = 2024
    page.periodForm.months = [11, 1, 11]
    page.tablePage.value = 3
    page.selectedOrderId.value = 'previous-order'
    assert.equal(harness.calls.length, 0)
    page.applyPeriod()
    assert.equal(page.tablePage.value, 0)
    assert.equal(page.selectedOrderId.value, '')
    assert.deepEqual(plain(page.selectedPeriod.value), { year: 2024, months: [1, 11] })
    assert.equal(harness.calls.length, 2)
    for (const call of harness.calls) {
      assert.equal(call.params.year, 2024)
      assert.equal(call.params.months, '1,11')
    }
    page.periodForm.months = []
    assert.equal(page.validPeriod.value, false)
    page.applyPeriod()
    assert.equal(harness.calls.length, 2)
    for (const call of harness.calls) call.resolve(call.kind === 'summary' ? summary(0) : { items: [], total: 0 })
    await settle()
  } finally { harness.dispose() }
})

test('respostas antigas não substituem período novo nem encerram seu carregamento', async () => {
  const harness = salesPage()
  try {
    const page = harness.page
    page.periodForm.months = [1]
    page.applyPeriod()
    const old = harness.calls.slice()
    page.periodForm.months = [3]
    page.applyPeriod()
    for (const call of old) call.resolve(call.kind === 'summary' ? summary(99) : { items: [{ id: 'old' }], total: 99 })
    await settle()
    assert.equal(page.ordersSummary.value, null)
    assert.equal(page.tableOrders.value.length, 0)
    assert.equal(page.summaryLoading.value, true)
    assert.equal(page.tableLoading.value, true)
    for (const call of harness.calls.slice(2)) call.resolve(call.kind === 'summary' ? summary(2) : { items: [{ id: 'new' }], total: 2 })
    await settle()
    assert.equal(page.ordersSummary.value.orderCount, 2)
    assert.equal(page.tableOrders.value[0].id, 'new')
    assert.equal(page.summaryLoading.value, false)
    assert.equal(page.tableLoading.value, false)
  } finally { harness.dispose() }
})

test('popup aceita ano 9 e consulta tabela e resumo com os meses selecionados', async () => {
  const harness = salesPage()
  try {
    const page = harness.page
    page.periodForm.year = 9
    page.periodForm.months = [2, 11]
    assert.equal(page.validPeriod.value, true)
    page.applyPeriod()
    assert.deepEqual(plain(page.selectedPeriod.value), { year: 9, months: [2, 11] })
    assert.equal(harness.calls.length, 2)
    for (const call of harness.calls) {
      assert.equal(call.params.year, 9)
      assert.equal(call.params.months, '2,11')
      call.resolve(call.kind === 'summary' ? summary(0) : { items: [], total: 0 })
    }
    await settle()
  } finally { harness.dispose() }
})

test('falha mostra erro sem dados do período anterior e permite repetir consulta', async () => {
  const harness = salesPage()
  try {
    const page = harness.page
    page.ordersSummary.value = summary(50)
    page.tableOrders.value = [{ id: 'old' }]
    page.applyPeriod()
    for (const call of harness.calls) call.reject(new Error('offline'))
    await settle()
    assert.equal(page.ordersSummary.value, null)
    assert.equal(page.tableOrders.value.length, 0)
    assert.equal(page.summaryError.value, 'offline')
    assert.equal(page.tableError.value, 'offline')
    const retryTable = page.loadTableOrders(false)
    const retrySummary = page.loadSummary()
    for (const call of harness.calls.slice(2)) call.resolve(call.kind === 'summary' ? summary(0) : { items: [], total: 0 })
    await Promise.all([retryTable, retrySummary])
    assert.equal(page.summaryError.value, '')
    assert.equal(page.tableError.value, '')
  } finally { harness.dispose() }
})

test('paginação e filtros de busca preservam o período selecionado', async () => {
  const harness = salesPage()
  try {
    const page = harness.page
    page.selectedPeriod.value = { year: 2023, months: [2, 7] }
    page.tableTotal.value = 100
    page.search.value = 'produto'
    page.status.value = 'Entregue'
    page.changeTablePage(1)
    const call = harness.calls[0]
    assert.deepEqual(call.params, { year: 2023, months: '2,7', limit: 25, offset: 25, status: 'Entregue', search: 'produto' })
    call.resolve({ items: [], total: 100 })
    await settle()
  } finally { harness.dispose() }
})

test('mock filtra antes da paginação e mantém resumo e datas diárias no mesmo período', () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/mock/demoData.ts'), 'utf8')
  const javascript = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const context = { exports: {}, Date }
  vm.runInNewContext(javascript, context)
  const mock = context.exports
  const year = new Date().getFullYear()
  const params = { year, months: '1,3,11' }
  const selected = mock.mockOrders.filter(order => {
    const [day, month, orderYear] = order.date.split('/').map(Number)
    return orderYear === year && [1, 3, 11].includes(month)
  })
  const page = mock.getMockOrdersPage({ ...params, limit: 2, offset: 1 })
  assert.equal(page.total, selected.length)
  assert.deepEqual(plain(page.items), plain(selected.slice(1, 3)))
  const totals = mock.getMockOrdersSummary(params)
  assert.equal(totals.orderCount, selected.filter(order => order.status !== 'Cancelado').length)
  assert.equal(totals.gross, selected.filter(order => order.status !== 'Cancelado').reduce((sum, order) => sum + order.gross, 0))
  assert.ok(totals.daily.every(row => [1, 3, 11].includes(Number(row.key.slice(5, 7)))))
  assert.equal(mock.getMockOrdersSummary({ year: year - 10, months: '1' }).ticket, 0)
  assert.equal(mock.getMockOrdersPage().total, mock.mockOrders.length)
  const date = selected[0].date.split('/').reverse().join('-')
  const daily = mock.getMockOrdersPage({ from: date, to: date, limit: 100 })
  assert.ok(daily.items.every(order => order.date.split('/').reverse().join('-') === date))
})

test('composable envia período à API e preserva chamadas sem filtro de outros consumidores', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/composables/useAppData.ts'), 'utf8').replaceAll('import.meta.dev', 'false')
  const javascript = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = []
  const context = {
    ...vue, exports: {}, require: () => ({}), process: { client: false }, URLSearchParams, Date,
    useRuntimeConfig: () => ({ public: { apiBase: 'http://example.invalid' } }),
    useState: (key, initial) => vue.ref(initial()),
    useAuth: () => ({ authHeaders: vue.ref({ Authorization: 'test' }) }),
    useTenantId: () => vue.ref('test-tenant'), useRoute: () => ({ path: '/vendas', query: {} }),
    $fetch: async (url, options) => { calls.push({ url, options }); return {} }
  }
  vm.runInNewContext(javascript, context)
  const api = context.exports.useAppData()
  await api.loadOrdersPage({ year: 2024, months: '1,11', offset: 25 })
  const url = new URL(calls[0].url)
  assert.equal(url.searchParams.get('year'), '2024')
  assert.equal(url.searchParams.get('months'), '1,11')
  assert.equal(url.searchParams.get('offset'), '25')
  await api.loadOrdersSummary({ year: 2024, months: '1,11' })
  assert.equal(calls[1].url, 'http://example.invalid/api/orders/summary')
  assert.deepEqual(plain(calls[1].options.query), { year: '2024', months: '1,11' })
  assert.equal(calls[1].options.headers.Authorization, 'test')
  await api.loadOrdersSummary()
  assert.deepEqual(plain(calls[2].options.query), {})
  await api.loadClientOrders('client-1')
  assert.equal(new URL(calls[3].url).searchParams.has('year'), false)
  assert.equal(new URL(calls[3].url).searchParams.get('clientId'), 'client-1')
  await api.loadOrdersPage({ year: 9, months: '2,11' })
  assert.equal(new URL(calls[4].url).searchParams.get('year'), '0009')
  assert.equal(new URL(calls[4].url).searchParams.get('months'), '2,11')
  await api.loadOrdersSummary({ year: 9, months: '2,11' })
  assert.deepEqual(plain(calls[5].options.query), { year: '0009', months: '2,11' })
})

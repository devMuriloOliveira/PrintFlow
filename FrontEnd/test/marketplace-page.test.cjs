const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

const source = fs.readFileSync(path.join(__dirname, '../app/components/marketplaces/MarketplacesPage.vue'), 'utf8')
const plain = value => JSON.parse(JSON.stringify(value))

function marketplacePage(channels = []) {
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const exposed = `globalThis.page = { saleValue, fees, net, netPercent, validSaleValue, marketplaceComparison, marketplacePageItems, marketplacePageLoading, marketplacePageError, loadMarketplacePage, marketplaceOrderLabel, canLinkMarketplaceOrder };`
  const javascript = ts.transpileModule(script + exposed, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const requests = []
  const context = {
    ...vue,
    useAppData: () => ({ marketplaces: vue.ref(channels), marketplaceIntegrations: vue.ref([]), products: vue.ref([]), loadMarketplaceOrdersPage: params => new Promise((resolve, reject) => requests.push({ params, resolve, reject })) }),
    useBusinessMetrics: () => ({}), useUi: () => ({ notify: () => {} }),
    useRoute: () => ({ query: { secao: 'pedidos' }, fullPath: '/marketplaces?secao=pedidos' }), useRouter: () => ({}),
    onMounted: () => {}, watch: () => {}
  }
  vm.runInNewContext(javascript, context)
  return { page: context.page, requests }
}

test('lista paginada apresenta também pedidos concluídos sem ocultar linhas e totais', async () => {
  const { page, requests } = marketplacePage()
  const loading = page.loadMarketplacePage()
  requests[0].resolve({ items: [{ id: 'done', fulfillmentStatus: 'fulfilled' }, { id: 'pending', requiresReview: true }], total: 50 })
  await loading
  const binding = source.match(/<tr v-for="order in ([^"]+)"/)[1]
  assert.equal(binding, 'marketplacePageItems')
  assert.deepEqual(plain(page.marketplacePageItems.value).map(order => order.id), ['done', 'pending'])
  assert.equal(page.marketplaceOrderLabel({ status: 'cancelled' }), 'Cancelado')
  assert.equal(page.marketplaceOrderLabel({ status: 'completed' }), 'Concluído')
  assert.equal(page.canLinkMarketplaceOrder({ status: 'cancelled' }), false)
  assert.equal(page.canLinkMarketplaceOrder({ status: 'refunded' }), false)
  assert.equal(page.canLinkMarketplaceOrder({ status: 'received' }), true)
})

test('comparação calcula as mesmas tarifas para cada canal configurado', () => {
  const { page } = marketplacePage([
    { id: 'a', name: 'Canal A', commission: 10, fixed: 5, financial: 2, ads: 3, others: 1 },
    { id: 'b', name: 'Canal B', commission: 5, fixed: 2, financial: 0, ads: 0, others: 0 }
  ])
  page.saleValue.value = 200
  assert.deepEqual(plain(page.fees.value), { commission: 20, fixed: 5, financial: 4, ads: 6, others: 2 })
  assert.equal(page.net.value, 163)
  assert.equal(page.netPercent.value, 81.5)
  assert.deepEqual(plain(page.marketplaceComparison.value).map(row => [row.name, row.totalFees, row.net]), [['Canal A', 37, 163], ['Canal B', 12, 188]])
})

test('seleção de produto fica indisponível quando o pedido não admite vínculo', () => {
  const { page } = marketplacePage()
  const select = source.match(/<select v-model="selectedProductByOrder\[order.id\]"[^>]+>/)[0]
  const expression = select.match(/:disabled="([^"]+)"/)[1]
  const disabled = order => vm.runInNewContext(expression, { order, canLinkMarketplaceOrder: page.canLinkMarketplaceOrder })
  for (const order of [{ status: 'cancelled' }, { status: 'refunded' }, { status: 'completed' }, { fulfillmentStatus: 'fulfilled' }, { requiresReview: true }, { printJobId: 'job' }, { fulfillmentPlanId: 'plan' }]) {
    assert.equal(disabled(order), true)
  }
  assert.equal(disabled({ status: 'received' }), false)
})

test('zero, campo vazio e valor inválido mantêm simulação finita e indisponível', () => {
  const { page } = marketplacePage([{ name: 'Canal A', commission: 10, fixed: 5 }])
  for (const value of [0, '', -1, 'inválido', NaN, Infinity]) {
    page.saleValue.value = value
    assert.equal(page.validSaleValue.value, false)
    assert.equal(page.net.value, 0)
    assert.equal(page.netPercent.value, 0)
    assert.ok(Object.values(page.fees.value).every(Number.isFinite))
    assert.ok(page.marketplaceComparison.value.every(row => Number.isFinite(row.net)))
  }
})

test('falha de carregamento não conserva linhas antigas nem afirma ausência de pedidos', async () => {
  const { page, requests } = marketplacePage()
  page.marketplacePageItems.value = [{ id: 'old' }]
  const loading = page.loadMarketplacePage()
  requests[0].reject(new Error('offline'))
  await loading
  assert.equal(page.marketplacePageError.value, 'offline')
  assert.equal(page.marketplacePageItems.value.length, 0)
  assert.equal(page.marketplacePageLoading.value, false)
})

test('resposta anterior não substitui a página recarregada nem encerra seu carregamento', async () => {
  const { page, requests } = marketplacePage()
  const previous = page.loadMarketplacePage()
  const current = page.loadMarketplacePage()
  requests[0].resolve({ items: [{ id: 'old' }], total: 1 })
  await previous
  assert.equal(page.marketplacePageItems.value.length, 0)
  assert.equal(page.marketplacePageLoading.value, true)
  requests[1].resolve({ items: [{ id: 'current' }], total: 1 })
  await current
  assert.equal(page.marketplacePageItems.value[0].id, 'current')
  assert.equal(page.marketplacePageLoading.value, false)
})

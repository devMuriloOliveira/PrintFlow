const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

function setup() {
  const source = fs.readFileSync(path.join(__dirname, '../app/pages/clientes/index.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const expose = '\nglobalThis.page = { selectClient, closeClient, loadClientHistory, retryClientHistory, selectedClientOrders, selectedClientOrdersError, selectedClientOrdersLoading, selectedClientId, clientOrdersPage, clientOrdersTotal }'
  const javascript = ts.transpileModule(source + expose, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = []
  const unmount = []
  const context = {
    ...vue, Date,
    onMounted: () => {}, onBeforeUnmount: callback => unmount.push(callback),
    useAppData: () => ({ clients: vue.ref([]), updateItem: async () => {}, loadClientOrders: (id, options) => new Promise((resolve, reject) => calls.push({ id, options, resolve, reject })) }),
    useBusinessMetrics: () => ({ bestClient: vue.ref(null) }), useUi: () => ({ notify: () => {} }),
    useRouter: () => ({}), useSubscriptionAccess: () => ({ load: async () => {} })
  }
  vm.runInNewContext(javascript, context)
  return { page: context.page, calls, unmount: () => unmount.forEach(callback => callback()) }
}

test('histórico permite consultar pedidos além dos 100 primeiros', async () => {
  const { page, calls } = setup()
  const orders = Array.from({ length: 103 }, (_, index) => ({ id: `order-${index}` }))
  let pending = page.selectClient({ id: 'client-1' })
  for (let index = 0; index < 5; index++) {
    if (index) pending = page.loadClientHistory(index)
    const call = calls[index]
    assert.equal(call.id, 'client-1')
    assert.equal(call.options.limit, 25)
    assert.equal(call.options.offset, index * 25)
    call.resolve({ items: orders.slice(index * 25, index * 25 + 25), total: 103 })
    await pending
    assert.equal(page.clientOrdersPage.value, index)
    assert.equal(page.clientOrdersTotal.value, 103)
  }
  assert.equal(page.selectedClientOrders.value.length, 3)
  assert.equal(page.selectedClientOrders.value[0].id, 'order-100')
})

test('falha permanece visível, preserva página e retry repete a página solicitada', async () => {
  const { page, calls } = setup()
  const first = page.selectClient({ id: 'client-1' })
  calls[0].resolve({ items: [{ id: 'saved' }], total: 70 })
  await first
  const next = page.loadClientHistory(1)
  calls[1].reject(new Error('offline'))
  await next
  assert.equal(page.selectedClientOrdersError.value, 'offline')
  assert.equal(page.selectedClientOrdersLoading.value, false)
  assert.equal(page.clientOrdersPage.value, 0)
  assert.equal(page.selectedClientOrders.value[0].id, 'saved')
  const retry = page.retryClientHistory()
  assert.equal(calls[2].options.offset, 25)
  calls[2].resolve({ items: [{ id: 'next' }], total: 70 })
  await retry
  assert.equal(page.selectedClientOrdersError.value, '')
  assert.equal(page.clientOrdersPage.value, 1)
  assert.equal(page.selectedClientOrders.value[0].id, 'next')
})

test('falha inicial mantém erro até retry bem-sucedido com histórico realmente vazio', async () => {
  const { page, calls } = setup()
  const initial = page.selectClient({ id: 'client-1' })
  calls[0].reject({ data: { error: 'Histórico indisponível' } })
  await initial
  assert.equal(page.selectedClientOrdersError.value, 'Histórico indisponível')
  assert.equal(page.selectedClientOrders.value.length, 0)
  assert.equal(page.selectedClientOrdersLoading.value, false)
  const retry = page.retryClientHistory()
  assert.equal(calls[1].options.offset, 0)
  calls[1].resolve({ items: [], total: 0 })
  await retry
  assert.equal(page.selectedClientOrdersError.value, '')
  assert.equal(page.selectedClientOrders.value.length, 0)
  assert.equal(page.clientOrdersTotal.value, 0)
})

test('página esvaziada após mudança dos pedidos volta à primeira antes de afirmar histórico vazio', async () => {
  for (const remaining of [[{ id: 'remaining-order' }], []]) {
    const { page, calls } = setup()
    const initial = page.selectClient({ id: 'client-1' })
    calls[0].resolve({ items: [{ id: 'previous-order' }], total: 30 })
    await initial
    const next = page.loadClientHistory(1)
    calls[1].resolve({ items: [], total: 0 })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 3)
    assert.equal(calls[2].options.offset, 0)
    assert.equal(page.selectedClientOrdersLoading.value, true)
    calls[2].resolve({ items: remaining, total: remaining.length })
    await next
    assert.equal(page.clientOrdersPage.value, 0)
    assert.equal(page.clientOrdersTotal.value, remaining.length)
    assert.equal(page.selectedClientOrders.value.length, remaining.length)
    assert.equal(page.selectedClientOrdersLoading.value, false)
    assert.equal(page.selectedClientOrdersError.value, '')
  }
})

test('trocar de cliente descarta sucesso e erro antigos sem encerrar o carregamento atual', async () => {
  const { page, calls } = setup()
  const first = page.selectClient({ id: 'client-1' })
  const second = page.selectClient({ id: 'client-2' })
  calls[0].reject(new Error('erro do cliente anterior'))
  await first
  assert.equal(page.selectedClientOrdersError.value, '')
  assert.equal(page.selectedClientOrdersLoading.value, true)
  calls[1].resolve({ items: [{ id: 'client-2-order' }], total: 1 })
  await second
  const old = page.loadClientHistory()
  const latest = page.selectClient({ id: 'client-3' })
  calls[2].resolve({ items: [{ id: 'old' }], total: 80 })
  await old
  assert.equal(page.selectedClientOrders.value.length, 0)
  assert.equal(page.selectedClientOrdersLoading.value, true)
  calls[3].resolve({ items: [], total: 0 })
  await latest
  assert.equal(page.selectedClientOrdersLoading.value, false)
})

test('fechar resumo ou desmontar a página invalida respostas pendentes', async () => {
  const { page, calls, unmount } = setup()
  const closed = page.selectClient({ id: 'client-1' })
  page.closeClient()
  calls[0].reject(new Error('offline'))
  await closed
  assert.equal(page.selectedClientId.value, '')
  assert.equal(page.selectedClientOrdersError.value, '')
  assert.equal(page.selectedClientOrdersLoading.value, false)
  const detached = page.selectClient({ id: 'client-2' })
  unmount()
  calls[1].resolve({ items: [{ id: 'detached' }], total: 1 })
  await detached
  assert.equal(page.selectedClientOrders.value.length, 0)
})

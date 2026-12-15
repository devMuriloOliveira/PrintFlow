const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

const source = fs.readFileSync(path.join(__dirname, '../app/pages/produtos/index.vue'), 'utf8')

function productPage(confirm = true) {
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const code = ts.transpileModule(script + '\nglobalThis.page = { removeProduct };', {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const requests = []
  const notifications = []
  const confirmations = []
  const subscriptionRefreshes = []
  const context = {
    ...vue,
    onMounted: () => {},
    useAppData: () => ({
      products: vue.ref([]),
      deleteItem: (resource, id) => new Promise((resolve, reject) => requests.push({ resource, id, resolve, reject }))
    }),
    useBusinessMetrics: () => ({}),
    useUi: () => ({ notify: (...args) => notifications.push(args) }),
    useRouter: () => ({}),
    useSubscriptionAccess: () => ({ load: async force => { subscriptionRefreshes.push(force) } }),
    formatNumber: value => String(value),
    formatCurrency: value => String(value),
    window: { confirm: message => { confirmations.push(message); return confirm } }
  }
  vm.runInNewContext(code, context)
  return { page: context.page, requests, notifications, confirmations, subscriptionRefreshes }
}

test('exclusão exige confirmação e produto identificado', async () => {
  const { page, requests, notifications, confirmations } = productPage(false)
  await page.removeProduct({ id: 'product-1', name: 'Peça' })
  await page.removeProduct({ name: 'Sem identificação' })
  assert.equal(confirmations.length, 1)
  assert.equal(requests.length, 0)
  assert.equal(notifications.length, 0)
})

test('cliques durante exclusão não enviam operações duplicadas e sucesso só aparece ao concluir', async () => {
  const { page, requests, notifications, confirmations, subscriptionRefreshes } = productPage()
  const first = page.removeProduct({ id: 'product-1', name: 'Peça' })
  const repeated = page.removeProduct({ id: 'product-1', name: 'Peça' })
  const other = page.removeProduct({ id: 'product-2', name: 'Outra peça' })
  const count = requests.length
  assert.equal(notifications.length, 0)
  for (const request of requests) request.resolve([])
  await Promise.all([first, repeated, other])
  assert.equal(count, 1)
  assert.equal(confirmations.length, 1)
  assert.equal(requests[0].resource, 'products')
  assert.equal(requests[0].id, 'product-1')
  assert.deepEqual(subscriptionRefreshes, [true])
  assert.deepEqual(notifications, [['Produto excluído com sucesso.']])
})

test('falha da API informa o motivo sem sucesso e permite nova tentativa', async () => {
  const { page, requests, notifications } = productPage()
  const failed = page.removeProduct({ id: 'product-1', name: 'Peça' })
  requests[0].reject({ data: { error: 'Produto possui vínculos.' } })
  await failed
  assert.deepEqual(notifications, [['Produto possui vínculos.', 'info']])

  const retry = page.removeProduct({ id: 'product-1', name: 'Peça' })
  assert.equal(requests.length, 2)
  requests[1].resolve([])
  await retry
  assert.deepEqual(notifications[1], ['Produto excluído com sucesso.'])
})

test('falha sem detalhes apresenta mensagem de exclusão compreensível', async () => {
  const { page, requests, notifications } = productPage()
  const failed = page.removeProduct({ id: 'product-1', name: 'Peça' })
  requests[0].reject({})
  await failed
  assert.deepEqual(notifications, [['Não foi possível excluir o produto.', 'info']])
})

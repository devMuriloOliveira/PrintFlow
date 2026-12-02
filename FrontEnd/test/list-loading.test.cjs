const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { parse, compileScript } = require('@vue/compiler-sfc')

// Exercise the actual SFC render branches with reactive data and event handlers.
// The in-memory host verifies content and controls, not browser layout or focus.
const renderer = vue.createRenderer({
  createElement: tag => ({ tag, tagName: tag.toUpperCase(), props: {}, children: [], options: [], addEventListener: () => {} }),
  createText: text => ({ text }), createComment: text => ({ comment: text }),
  setText: (node, text) => { node.text = text },
  setElementText: (node, text) => { node.children = [{ text }] },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1],
  patchProp: (node, key, previous, value) => { node.props[key] = value },
  insert: (node, parent, anchor) => {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
    const index = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
    node.parent = parent
  },
  remove: node => { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) }
})

const textOf = node => node.text ?? (node.children || []).map(textOf).join(' ')
const findNode = (node, predicate) => predicate(node) ? node : (node.children || []).map(child => findNode(child, predicate)).find(Boolean)
const fixture = {
  clientes: { clients: [{ id: 'client-1', name: 'Cliente atual', status: 'active', revenue: 123, orders: 1 }] },
  despesas: { expenses: [{ id: 'expense-1', description: 'Despesa atual', value: 123, category: 'Material', date: '2026-12-01', status: 'Pago', recurrence: 'Não recorrente' }] },
  filamentos: { filaments: [{ id: 'filament-1', name: 'Filamento atual', remaining: 123, initial: 1000, cost: 60, material: 'PLA' }] }
}
const resource = { clientes: 'clients', despesas: 'expenses', filamentos: 'filaments' }
const captions = { clientes: 'Cliente atual', despesas: 'Despesa atual', filamentos: 'Filamento atual' }

function setup(pageName, { pending = true, populated = false } = {}) {
  const filename = path.join(__dirname, `../app/pages/${pageName}/index.vue`)
  const { descriptor, errors } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  assert.deepEqual(errors, [])
  const compiled = compileScript(descriptor, { id: pageName, inlineTemplate: true })
  const javascript = ts.transpileModule(compiled.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const data = Object.fromEntries(['clients', 'expenses', 'expenseSegments', 'filaments', 'products', 'printJobs'].map(key => [key, vue.ref([])]))
  if (populated) data[resource[pageName]].value = fixture[pageName][resource[pageName]]
  data.pending = vue.ref(pending)
  data.error = vue.ref(null)
  data.tenantId = vue.ref('test-tenant')
  const requests = []
  data.refreshAppData = force => {
    data.pending.value = true
    data.error.value = null
    return new Promise(resolve => requests.push({ force, finish: success => {
      if (success) data[resource[pageName]].value = [...fixture[pageName][resource[pageName]]]
      else data.error.value = 'API indisponível'
      data.pending.value = false
      resolve()
    } }))
  }
  data.listFilamentMovements = async () => []
  const noop = async () => {}
  data.updateItem = noop; data.deleteItem = noop; data.generateRecurringExpenses = noop; data.loadClientOrders = noop
  const metrics = new Proxy({ percent: number => `${number}%` }, { get: (target, key) => target[key] || vue.ref(0) })
  const context = {
    ...vue, exports: {}, require, Date,
    useAppData: () => data, useBusinessMetrics: () => metrics,
    useUi: () => ({ notify: () => {} }),
    useRouter: () => ({ currentRoute: vue.ref({ fullPath: `/${pageName}` }) }),
    useSubscriptionAccess: () => ({ load: noop, isLimitReached: () => false })
  }
  vm.runInNewContext(javascript, context)
  const app = renderer.createApp(context.exports.default)
  const slotComponent = { props: ['title', 'subtitle'], setup: (props, { slots }) => () => vue.h('section', [props.title, props.subtitle, slots.default?.()]) }
  for (const name of ['PageHeader', 'PlanLimitNotice', 'PanelCard', 'NuxtLink', 'UiIcon', 'DonutChart', 'UiDateInput']) app.component(name, slotComponent)
  app.component('MetricCard', { props: ['label', 'value'], setup: props => () => vue.h('article', `${props.label}: ${props.value}`) })
  app.config.globalProperties.formatCurrency = value => `R$ ${Number(value || 0)}`
  app.config.globalProperties.formatNumber = value => String(Number(value || 0))
  const root = { children: [] }
  app.mount(root)
  return { data, requests, root, dispose: () => app.unmount() }
}

test('filamentos: retry após falha de saldo recupera o formulário sem repetir a movimentação', async () => {
  const filename = path.join(__dirname, '../app/pages/filamentos/index.vue')
  const source = fs.readFileSync(filename, 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const requests = []
  const movementsCreated = []
  const data = {
    filaments: vue.ref([...fixture.filamentos.filaments]), products: vue.ref([]), printJobs: vue.ref([]),
    pending: vue.ref(false), error: vue.ref(null), tenantId: vue.ref('test-tenant'),
    listFilamentMovements: async () => [],
    createFilamentMovement: async (id, movement) => { movementsCreated.push({ id, movement }) },
    refreshAppData: force => new Promise(resolve => {
      data.pending.value = true
      data.error.value = null
      requests.push({ force, finish: success => {
        data.error.value = success ? null : 'offline'
        if (success) data.filaments.value = [...fixture.filamentos.filaments]
        data.pending.value = false
        resolve()
      } })
    })
  }
  const context = {
    ...vue, onBeforeUnmount: () => {},
    useAppData: () => data, useBusinessMetrics: () => ({}), useUi: () => ({ notify: () => {} }),
    useRouter: () => ({ currentRoute: vue.ref({ fullPath: '/filamentos' }) })
  }
  const expose = '\nglobalThis.page = { movement, saveMovement, retryFilaments, stockRefreshError, movementSaving, stockRefreshing }'
  vm.runInNewContext(ts.transpileModule(source + expose, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, context)
  const { page } = context
  Object.assign(page.movement, { quantity: 20, reason: 'Reposição de teste' })
  const saving = page.saveMovement()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(movementsCreated.length, 1)
  assert.equal(requests.length, 1)
  requests[0].finish(false)
  await saving
  assert.match(page.stockRefreshError.value, /Não foi possível atualizar o saldo/)
  const retry = page.retryFilaments()
  assert.equal(requests[1].force, true)
  requests[1].finish(true)
  await retry
  assert.equal(movementsCreated.length, 1)
  assert.equal(page.stockRefreshError.value, '')
  assert.equal(page.movementSaving.value, false)
  assert.equal(page.stockRefreshing.value, false)
})

for (const name of Object.keys(resource)) {
  test(`${name}: carga inicial e falha não apresentam lista vazia como resultado confirmado`, async () => {
    const { root, data, dispose } = setup(name)
    assert.match(textOf(root), /Carregando/)
    assert.doesNotMatch(textOf(root), /Nenhum[ae]? .*encontrad[oa]/)
    data.pending.value = false
    data.error.value = 'offline'
    await vue.nextTick()
    assert.match(textOf(root), /Não foi possível carregar/)
    assert.doesNotMatch(textOf(root), /Nenhum[ae]? .*encontrad[oa]/)
    data.error.value = null
    await vue.nextTick()
    assert.match(textOf(root), /Nenhum[ae]? .*encontrad[oa]/)
    if (name === 'filamentos') assert.doesNotMatch(textOf(root), /Registrar movimentacao|Calculadora de Custo/)
    dispose()
  })

  test(`${name}: atualização e erro ocultam dados anteriores; retry força carga e restaura conteúdo`, async () => {
    const { root, data, requests, dispose } = setup(name, { pending: false, populated: true })
    assert.match(textOf(root), new RegExp(captions[name]))
    data.pending.value = true
    await vue.nextTick()
    assert.match(textOf(root), /Carregando/)
    assert.doesNotMatch(textOf(root), new RegExp(captions[name]))
    assert.equal(findNode(root, node => node.tag === 'article'), undefined)
    data.pending.value = false
    data.error.value = 'offline'
    await vue.nextTick()
    assert.doesNotMatch(textOf(root), new RegExp(captions[name]))
    assert.equal(findNode(root, node => node.tag === 'article'), undefined)
    const retry = findNode(root, node => node.tag === 'button' && textOf(node) === 'Tentar novamente')
    assert.ok(retry)
    retry.props.onClick()
    assert.equal(requests[0].force, true)
    await vue.nextTick()
    assert.match(textOf(root), /Carregando/)
    assert.equal(findNode(root, node => node.tag === 'button' && textOf(node) === 'Tentar novamente'), undefined)
    requests[0].finish(false)
    await vue.nextTick()
    assert.match(textOf(root), /Não foi possível carregar/)
    findNode(root, node => node.tag === 'button' && textOf(node) === 'Tentar novamente').props.onClick()
    requests[1].finish(true)
    await vue.nextTick()
    assert.match(textOf(root), new RegExp(captions[name]))
    assert.doesNotMatch(textOf(root), /Não foi possível carregar|Carregando clientes|Carregando despesas|Carregando filamentos/)
    dispose()
  })
}

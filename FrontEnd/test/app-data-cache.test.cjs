const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

const source = fs.readFileSync(path.join(__dirname, '../app/composables/useAppData.ts'), 'utf8')
  .replace(/^import\s*\{[\s\S]*?\}\s*from\s*'~\/mock\/demoData'\s*/, '')
  .replace(/import\.meta\.dev/g, 'false')
const javascript = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const plain = value => JSON.parse(JSON.stringify(value))
const appData = (resource, items) => ({ products: [], orders: [], printJobs: [], expenses: [], filaments: [], printers: [], marketplaces: [], marketplaceOrders: [], marketplaceIntegrations: [], clients: [], expenseSegments: [], goals: [], settings: null, [resource]: items })

function setup(initialPath) {
  const states = new Map()
  const requests = []
  const route = { path: initialPath, fullPath: initialPath, query: {} }
  const tenant = vue.ref('tenant-a')
  const context = {
    ...vue, exports: {}, process: { client: true }, AbortController, Date,
    watch: () => {},
    useRuntimeConfig: () => ({ public: { apiBase: '', useMockData: 'false' } }),
    useAuth: () => ({ authHeaders: vue.computed(() => ({ 'X-Test-Tenant': tenant.value })) }),
    useTenantId: () => tenant,
    useRoute: () => route,
    useState: (key, factory) => {
      if (!states.has(key)) states.set(key, vue.ref(key === 'app-data-loaded' ? true : factory()))
      return states.get(key)
    },
    $fetch: (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject }))
  }
  vm.runInNewContext(javascript, context)
  const app = context.exports.useAppData()
  const navigate = pathname => { route.path = pathname; route.fullPath = pathname; route.query = {} }
  const load = async (resource, items, force = false) => {
    const before = requests.length
    const pending = app.refreshAppData(force)
    assert.equal(requests.length, before + 1, 'a lista precisa buscar os dados atuais')
    requests.at(-1).resolve(appData(resource, items))
    await pending
  }
  return { app, requests, tenant, navigate, load, consumer: () => context.exports.useAppData() }
}

for (const [resource, listPath, formPath] of [
  ['clients', '/clientes', '/clientes/novo'],
  ['expenses', '/despesas', '/despesas/nova'],
  ['filaments', '/filamentos', '/filamentos/novo']
]) {
  test(`${resource}: voltar do cadastro não restaura o cache anterior à criação`, async () => {
    const { app, requests, navigate, load } = setup(listPath)
    const previous = { id: 'previous', name: 'Anterior' }
    const created = { id: 'created', name: 'Criado' }
    await load(resource, [previous])
    navigate(formPath)
    await app.refreshAppData()
    const saving = app.createItem(resource, { name: created.name })
    assert.equal(requests.at(-1).options.method, 'POST')
    requests.at(-1).resolve([created, previous])
    await saving
    navigate(listPath)
    await load(resource, [created, previous])
    assert.deepEqual(plain(app[resource].value), [created, previous])
    const before = requests.length
    await app.refreshAppData()
    assert.equal(requests.length, before, 'a nova lista continua disponível no cache')
    assert.deepEqual(plain(app[resource].value), [created, previous])
  })
}

test('produto criado como item único preserva o catálogo ao voltar do formulário', async () => {
  const { app, requests, navigate, load } = setup('/produtos')
  const previous = { id: 'old', sku: 'OLD', name: 'Existente' }
  const created = { id: 'new', sku: 'NEW', name: 'Novo' }
  await load('products', [previous])
  navigate('/produtos/novo')
  await load('products', [])
  const saving = app.createProduct({ sku: created.sku, name: created.name })
  requests.at(-1).resolve(created)
  assert.deepEqual(plain(await saving), created)
  navigate('/produtos')
  await load('products', [created, previous])
  assert.deepEqual(plain(app.products.value), [created, previous])
})

test('GET iniciado antes da mutação não sobrescreve a lista atualizada', async () => {
  const { app, requests, load } = setup('/clientes')
  const previous = { id: 'old' }
  const created = { id: 'new' }
  await load('clients', [previous])
  const loading = app.refreshAppData(true)
  const staleRequest = requests.at(-1)
  const saving = app.createItem('clients', created)
  requests.at(-1).resolve([created, previous])
  await saving
  staleRequest.resolve(appData('clients', [previous]))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(app.clients.value), [created, previous])
  const currentRequest = requests.at(-1)
  assert.notEqual(currentRequest, staleRequest)
  assert.ok(currentRequest.url.startsWith('/api/app-data'))
  currentRequest.resolve(appData('clients', [created, previous]))
  await loading
  assert.deepEqual(plain(app.clients.value), [created, previous])
})

test('consumidores concorrentes compartilham uma única revalidação após mutação', async () => {
  const { app, requests, consumer } = setup('/clientes')
  const header = consumer()
  const sidebar = consumer()
  const waiting = [app.refreshAppData(), header.refreshAppData(), sidebar.refreshAppData()]
  assert.equal(requests.length, 1, 'a primeira consulta é compartilhada')
  const staleRequest = requests[0]
  const current = [{ id: 'new' }, { id: 'old' }]
  const saving = app.createItem('clients', current[0])
  requests.at(-1).resolve(current)
  await saving
  staleRequest.resolve(appData('clients', [{ id: 'old' }]))
  await new Promise(resolve => setImmediate(resolve))
  const getRequests = requests.filter(request => request.url.startsWith('/api/app-data'))
  assert.equal(getRequests.length, 2, 'os três consumidores compartilham somente uma nova consulta')
  assert.equal(getRequests[1].options.signal.aborted, false)
  getRequests[1].resolve(appData('clients', current))
  await Promise.all(waiting)
  for (const instance of [app, header, sidebar]) assert.deepEqual(plain(instance.clients.value), current)
  await Promise.all([app.refreshAppData(), header.refreshAppData(), sidebar.refreshAppData()])
  assert.equal(requests.length, 3, 'depois da revalidação todos reutilizam o cache atual')
})

test('respostas pendentes de outro tenant não alteram dados nem cache do tenant atual', async () => {
  const { app, requests, tenant, navigate, load } = setup('/clientes')
  await load('clients', [{ id: 'a-old' }])
  const oldLoading = app.refreshAppData(true)
  const oldGet = requests.at(-1)
  const oldSaving = app.createItem('clients', { id: 'a-new' })
  const oldPost = requests.at(-1)
  tenant.value = 'tenant-b'
  const current = [{ id: 'b-only' }]
  await load('clients', current, true)
  oldPost.resolve([{ id: 'a-new' }, { id: 'a-old' }])
  await oldSaving
  oldGet.resolve(appData('clients', [{ id: 'a-old' }]))
  await oldLoading
  assert.deepEqual(plain(app.clients.value), current)
  navigate('/clientes/novo')
  await app.refreshAppData()
  navigate('/clientes')
  const before = requests.length
  await app.refreshAppData()
  assert.equal(requests.length, before, 'resposta do tenant anterior não invalida o cache atual')
  assert.deepEqual(plain(app.clients.value), current)
})

for (const [outcome, deduplicated] of [['resolve', false], ['reject', false], ['resolve', true], ['reject', true]]) {
  test(`loader compartilhado continua ativo após ${outcome} da rota anterior${deduplicated ? ' com consumidores deduplicados' : ''}`, async () => {
    const { app, requests, consumer, navigate } = setup('/clientes')
    const sidebar = consumer()
    const oldLoading = app.refreshAppData()
    const oldRequest = requests.at(-1)
    assert.equal(app.pending.value, true)

    navigate('/despesas')
    const currentLoading = sidebar.refreshAppData()
    const currentRequest = requests.at(-1)
    const duplicateLoading = deduplicated ? app.refreshAppData() : Promise.resolve()
    assert.equal(requests.length, 2, 'a troca de rota inicia somente a consulta necessária')

    if (outcome === 'resolve') oldRequest.resolve(appData('clients', [{ id: 'old-client' }]))
    else oldRequest.reject(new Error('Falha na rota anterior'))
    await oldLoading
    for (const instance of [app, sidebar]) {
      assert.equal(instance.pending.value, true, 'a conclusão antiga não pode ocultar o carregamento atual')
      assert.equal(instance.error.value, null, 'uma falha da rota anterior não deve aparecer na rota atual')
    }

    const current = [{ id: 'expense-current' }]
    currentRequest.resolve(appData('expenses', current))
    await Promise.all([currentLoading, duplicateLoading])
    for (const instance of [app, sidebar]) {
      assert.equal(instance.pending.value, false)
      assert.equal(instance.error.value, null)
      assert.deepEqual(plain(instance.expenses.value), current)
    }
  })
}

test('erro da consulta atual encerra o loader compartilhado e permite tentar novamente', async () => {
  const { app, requests, consumer } = setup('/clientes')
  const header = consumer()
  const loading = app.refreshAppData()
  const sharedLoading = header.refreshAppData()
  assert.equal(requests.length, 1)
  assert.equal(header.pending.value, true)
  requests[0].reject(new Error('Consulta indisponível'))
  await Promise.all([loading, sharedLoading])
  for (const instance of [app, header]) {
    assert.equal(instance.pending.value, false)
    assert.ok(instance.error.value, 'a lista deve distinguir uma falha de uma resposta vazia')
  }

  const retrying = header.refreshAppData(true)
  assert.equal(app.pending.value, true)
  assert.equal(app.error.value, null)
  requests.at(-1).resolve(appData('clients', []))
  await retrying
  assert.equal(app.pending.value, false)
  assert.equal(app.error.value, null)
  assert.deepEqual(plain(app.clients.value), [])
})

test('voltar a uma rota em cache encerra o loader e descarta erro de consulta anterior', async () => {
  const { app, requests, navigate, load, consumer } = setup('/despesas')
  const cached = [{ id: 'cached-expense' }]
  await load('expenses', cached)
  const header = consumer()
  navigate('/clientes')
  const oldLoading = header.refreshAppData()
  const oldRequest = requests.at(-1)
  assert.equal(app.pending.value, true)

  navigate('/despesas')
  const requestCount = requests.length
  await app.refreshAppData()
  assert.equal(requests.length, requestCount, 'retorno ao cache não dispara outra consulta')
  assert.equal(header.pending.value, false, 'os dados em cache já estão disponíveis')
  assert.deepEqual(plain(header.expenses.value), cached)
  oldRequest.reject(new Error('Consulta anterior indisponível'))
  await oldLoading
  assert.equal(header.pending.value, false)
  assert.equal(header.error.value, null)
  assert.deepEqual(plain(header.expenses.value), cached)
})

for (const [outcome, completion] of [['reject', 'antes'], ['reject', 'depois'], ['resolve', 'antes'], ['resolve', 'depois']]) {
  test(`retry forçado ignora ${outcome} antigo ${completion} da resposta atual mesmo com consumidor deduplicado`, async () => {
    const { app, requests, consumer } = setup('/clientes')
    const header = consumer()
    const oldLoading = app.refreshAppData()
    const sharedOldLoading = header.refreshAppData()
    const oldRequest = requests.at(-1)
    assert.equal(requests.length, 1)

    const retrying = app.refreshAppData(true)
    const currentRequest = requests.at(-1)
    assert.equal(requests.length, 2)
    assert.equal(oldRequest.options.signal.aborted, true)
    assert.equal(currentRequest.options.signal.aborted, false)
    const current = [{ id: 'current-client' }]
    const finishOld = async () => {
      if (outcome === 'reject') oldRequest.reject(new Error('Consulta cancelada pelo retry'))
      else oldRequest.resolve(appData('clients', [{ id: 'outdated-client' }]))
      await Promise.all([oldLoading, sharedOldLoading])
    }

    if (completion === 'antes') {
      await finishOld()
      assert.equal(app.pending.value, true, 'o retry continua aguardando a resposta atual')
      assert.equal(header.error.value, null, 'o consumidor deduplicado deve ignorar falhas da consulta substituída')
      assert.deepEqual(plain(app.clients.value), [], 'a resposta substituída não pode aparecer durante o retry')
    }
    currentRequest.resolve(appData('clients', current))
    await retrying
    if (completion === 'depois') await finishOld()
    for (const instance of [app, header]) {
      assert.equal(instance.pending.value, false)
      assert.equal(instance.error.value, null)
      assert.deepEqual(plain(instance.clients.value), current)
    }
  })
}

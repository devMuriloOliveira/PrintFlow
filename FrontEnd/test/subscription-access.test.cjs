const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

const source = fs.readFileSync(path.join(__dirname, '../app/composables/useSubscriptionAccess.ts'), 'utf8')
const javascript = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const plan = (code, used = 0) => ({ planCode: code, status: 'active', features: { marketplaces: code !== 'free' }, usage: { products: { used, limit: 5 } } })

function setup() {
  const states = new Map()
  const requests = []
  const user = vue.ref({ id: 'a', tenantId: 'tenant-a' })
  const context = { ...vue, exports: {}, useAuth: () => ({ user }), useAppData: () => ({ getSubscriptionAccess: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) }),
    useState: (key, factory) => { if (!states.has(key)) states.set(key, vue.ref(factory())); return states.get(key) } }
  vm.runInNewContext(javascript, context)
  return { access: context.exports.useSubscriptionAccess(), user, requests }
}

test('nova consulta atualiza limite apos liberar uma vaga', async () => {
  const { access, requests } = setup()
  let pending = access.load()
  requests[0].resolve(plan('free', 5)); await pending
  assert.equal(access.isLimitReached('products'), true)
  pending = access.load()
  assert.equal(requests.length, 2)
  requests[1].resolve(plan('free', 4)); await pending
  assert.equal(access.isLimitReached('products'), false)
})

test('resultado de conta anterior nao aparece nem sobrescreve a conta atual', async () => {
  const { access, user, requests } = setup()
  const old = access.load()
  user.value = { id: 'b', tenantId: 'tenant-b' }
  const current = access.load()
  requests[0].resolve(plan('free', 5)); await old
  await vue.nextTick()
  assert.equal(access.access.value, null)
  assert.equal(requests.length, 2)
  requests[1].resolve(plan('starter')); await current
  assert.equal(access.access.value.planCode, 'starter')
  assert.equal(access.isLocked('/marketplaces'), false)
})

test('falha temporaria permite tentar de novo', async () => {
  const { access, requests } = setup()
  let pending = access.load()
  requests[0].reject(new Error('offline')); await pending
  assert.ok(access.error.value)
  pending = access.load()
  assert.equal(requests.length, 2)
  requests[1].resolve(plan('free', 1)); await pending
  assert.equal(access.error.value, null)
})

test('FREE acessa consultas de relatorios, mas marketplace permanece bloqueado', async () => {
  const { access, requests } = setup()
  const pending = access.load()
  requests[0].resolve({ ...plan('free'), features: { marketplaces: false, advancedReports: false } })
  await pending
  assert.equal(access.isLocked('/relatorios?secao=financeiro'), false)
  assert.equal(access.isLocked('/marketplaces'), true)
})

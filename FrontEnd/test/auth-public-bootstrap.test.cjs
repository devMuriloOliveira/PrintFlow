const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const source = fs.readFileSync(path.join(__dirname, '../app/middleware/auth.global.ts'), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText

function middlewareFor(auth) {
  const context = { exports: {}, defineNuxtRouteMiddleware: fn => fn, useAuth: () => auth, navigateTo: route => route }
  vm.runInNewContext(compiled, context)
  return context.exports.default
}

test('login page does not wait for a pending session restoration', async () => {
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  let calls = 0
  const auth = { ready: { value: false }, isAuthenticated: { value: false }, restore: () => { calls++; return pending } }
  const middleware = middlewareFor(auth)
  const navigation = middleware({ path: '/login' })
  const result = await Promise.race([Promise.resolve(navigation).then(() => 'render'), new Promise(resolve => setTimeout(() => resolve('blocked'), 100))])
  complete()
  assert.equal(result, 'render')
  assert.equal(calls, 1)
})

test('protected pages still wait for restoration and reject an anonymous visitor', async () => {
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  const auth = { ready: { value: false }, isAuthenticated: { value: false }, restore: () => pending }
  const navigation = middlewareFor(auth)({ path: '/vendas' })
  let settled = false
  Promise.resolve(navigation).then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(settled, false)
  complete()
  assert.equal(await navigation, '/login')
})

test('authenticated visitors still leave the login page and other public routes wait for restore', async () => {
  const authenticated = { ready: { value: true }, isAuthenticated: { value: true }, restore: async () => {} }
  assert.equal(await middlewareFor(authenticated)({ path: '/login' }), '/')
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  const anonymous = { ready: { value: false }, isAuthenticated: { value: false }, restore: () => pending }
  const navigation = middlewareFor(anonymous)({ path: '/verificar-email' })
  let settled = false
  Promise.resolve(navigation).then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(settled, false)
  complete()
  assert.equal(await navigation, undefined)
})

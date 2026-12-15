const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

function loadAuth(fetch) {
  const source = fs.readFileSync(path.join(__dirname, '../app/composables/useAuth.ts'), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const state = new Map()
  const context = { exports: {}, ...vue, process: { client: false }, useRuntimeConfig: () => ({ public: { apiBase: 'http://localhost:3333/' } }), useState: (key, init) => { if (!state.has(key)) state.set(key, vue.ref(init())); return state.get(key) }, $fetch: fetch, setTimeout, clearTimeout, Date, atob }
  vm.runInNewContext(compiled, context)
  return context.exports.useAuth()
}

function loadVerification({ token, fetch = async () => ({}), resend = async () => ({}) } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../app/pages/verificar-email/index.vue'), 'utf8')
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const compiled = ts.transpileModule(`${script}\nglobalThis.page = { status, resendEmail, resendLoading, resendMessage, resendError, requestResend }`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  let mounted
  const context = { ...vue, definePageMeta() {}, useRoute: () => ({ query: token ? { token } : {} }), useRuntimeConfig: () => ({ public: { apiBase: 'http://localhost:3333' } }), useAuth: () => ({ resendEmailVerification: resend }), onMounted: callback => { mounted = callback }, $fetch: fetch }
  vm.runInNewContext(compiled, context)
  return { page: context.page, mount: () => mounted() }
}

test('email verification resend posts the email without creating a session', async () => {
  const auth = loadAuth(async (url, options) => {
    assert.equal(url, 'http://localhost:3333/api/auth/verify-email/resend')
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(JSON.stringify(options.body)), { email: 'pending@example.test' })
    assert.equal(options.headers, undefined)
    return { message: 'Solicitação recebida.', accessToken: 'unexpected-fixture-token', user: { id: 'unexpected' } }
  })
  await auth.resendEmailVerification('pending@example.test')
  assert.equal(auth.token.value, '')
  assert.equal(auth.user.value, null)
  assert.equal(auth.isAuthenticated.value, false)
})

test('expired verification link can request a new link once while pending and retry after failure', async () => {
  let rejectRequest
  let attempts = 0
  const state = loadVerification({ token: 'expired-fixture', fetch: async () => { throw { data: { error: 'Link inválido ou expirado.' } } }, resend: () => { attempts++; return new Promise((resolve, reject) => { rejectRequest = reject }) } })
  await state.mount()
  assert.equal(state.page.status.value, 'error')
  state.page.resendEmail.value = 'pending@example.test'
  const pending = state.page.requestResend()
  assert.equal(state.page.resendLoading.value, true)
  await state.page.requestResend()
  assert.equal(attempts, 1)
  rejectRequest(new Error('network-fixture-detail'))
  await pending
  assert.equal(state.page.resendLoading.value, false)
  assert.match(state.page.resendError.value, /tente novamente/i)
  assert.doesNotMatch(state.page.resendError.value, /network-fixture-detail/)
  const retry = state.page.requestResend()
  assert.equal(attempts, 2)
  rejectRequest({ statusCode: 429 })
  await retry
  assert.match(state.page.resendError.value, /aguarde/i)
})

test('request page without a token stays available and successful resend does not promise delivery', async () => {
  let verificationCalls = 0
  const state = loadVerification({ fetch: async () => { verificationCalls++ }, resend: async () => ({ message: 'Enviado pelo fixture.' }) })
  await state.mount()
  assert.equal(state.page.status.value, 'request')
  assert.equal(verificationCalls, 0)
  state.page.resendEmail.value = 'pending@example.test'
  await state.page.requestResend()
  assert.match(state.page.resendMessage.value, /se.*pendente/i)
  assert.doesNotMatch(state.page.resendMessage.value, /enviad[oa]|entregue/i)
  assert.equal(state.page.resendLoading.value, false)
  assert.equal(state.page.resendError.value, '')
})

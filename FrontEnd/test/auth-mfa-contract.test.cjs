const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function loadComposable(relativePath, fetch) {
  const source = fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const state = new Map()
  const context = { exports: {}, process: { client: false }, useRuntimeConfig: () => ({ public: { apiBase: 'http://localhost:3333' } }), useState: (key, init) => { if (!state.has(key)) state.set(key, { value: init() }); return state.get(key) }, computed: fn => ({ get value() { return fn() } }), $fetch: fetch, setTimeout, clearTimeout, Date, atob }
  vm.runInNewContext(compiled, context)
  return context.exports
}

test('MFA setup uses the POST method required by the API', async () => {
  const fetch = async (url, options = {}) => {
    assert.match(url, /\/api\/auth\/mfa\/setup$/)
    assert.equal(options.method, 'POST')
    return { secret: 'fixture', otpauthUri: 'fixture' }
  }
  const { useAuth } = loadComposable('../app/composables/useAuth.ts', fetch)
  assert.equal((await useAuth().setupMfa()).secret, 'fixture')
})

test('MFA disable sends password and current authenticator code as confirmation options', async () => {
  const fetch = async (url, options = {}) => {
    assert.match(url, /\/api\/auth\/mfa\/disable$/)
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(JSON.stringify(options.body)), { currentPassword: '', code: '123456' })
    return { status: 'disabled' }
  }
  const { useAuth } = loadComposable('../app/composables/useAuth.ts', fetch)
  assert.equal((await useAuth().disableMfa('', '123456')).status, 'disabled')
})

test('Google challenge does not create a customer session before MFA succeeds', async () => {
  const calls = []
  const fetch = async (url) => { calls.push(url); return url.endsWith('/google') ? { mfaRequired: true, challengeToken: 'challenge' } : { accessToken: 'fixture', user: { id: 'user' } } }
  const { useAuth } = loadComposable('../app/composables/useAuth.ts', fetch)
  const auth = useAuth()
  const result = await auth.loginWithGoogle('fixture')
  assert.equal(result.mfaRequired, true)
  assert.equal(auth.isAuthenticated.value, false)
  await auth.completeMfaLogin(result.challengeToken, '123456')
  assert.equal(auth.user.value.id, 'user')
  assert.equal(calls.length, 2)
})

test('admin checks authorization only after completing the MFA challenge', async () => {
  const calls = []
  const fetch = async (url) => {
    calls.push(url)
    if (url.endsWith('/mfa/login')) return { accessToken: 'fixture', user: { id: 'admin' } }
    if (url.endsWith('/auth/login')) return { mfaRequired: true, challengeToken: 'challenge' }
    return {}
  }
  const { useAdminSession } = loadComposable('../../AdminFrontEnd/app/composables/useAdminSession.ts', fetch)
  const session = useAdminSession()
  const result = await session.login('admin@example.test', 'fixture')
  assert.equal(result.mfaRequired, true)
  assert.equal(session.token.value, '')
  assert.equal(calls.length, 1)
  assert.equal((await session.completeMfaLogin(result.challengeToken, '123456')).adminAuthorized, true)
  assert.equal(session.user.value.id, 'admin')
  assert.match(calls[2], /platform-admin\/overview$/)
})

for (const [label, failure] of [
  ['403', { status: 403 }],
  ['500', { status: 500 }],
  ['network', new TypeError('Failed to fetch')]
]) {
  test(`admin preserves confirmed MFA removal after overview ${label} without keeping an admin session`, async () => {
    const calls = []
    const { useAdminSession } = loadComposable('../../AdminFrontEnd/app/composables/useAdminSession.ts', async (url) => {
      calls.push(url)
      if (url.endsWith('/mfa/login')) return { accessToken: 'fixture', user: { id: 'fixture' }, mfaReset: true }
      throw failure
    })
    const session = useAdminSession()
    const result = await session.completeMfaLogin('challenge', '', 'reserve', true)
    assert.equal(result.mfaReset, true)
    assert.equal(result.adminAuthorized, false)
    assert.equal(result.user, undefined)
    assert.equal(session.token.value, '')
    assert.equal(session.user.value, null)
    assert.deepEqual(JSON.parse(JSON.stringify(session.headers.value)), {})
    assert.equal(calls.length, 2, 'No logout or cookie-changing request is added')
  })
}

for (const confirmation of [undefined, false, 'true']) {
  test(`admin does not claim MFA removal without explicit server confirmation (${confirmation})`, async () => {
    const failure = { status: 403 }
    const { useAdminSession } = loadComposable('../../AdminFrontEnd/app/composables/useAdminSession.ts', async (url) => {
      if (url.endsWith('/mfa/login')) return { accessToken: 'fixture', user: { id: 'fixture' }, mfaReset: confirmation }
      throw failure
    })
    const session = useAdminSession()
    await assert.rejects(session.completeMfaLogin('challenge', '', 'reserve', true), error => error === failure)
    assert.equal(session.token.value, '')
    assert.equal(session.user.value, null)
  })
}

for (const [label, relativePath, exportName] of [
  ['customer', '../app/composables/useAuth.ts', 'useAuth'],
  ['admin', '../../AdminFrontEnd/app/composables/useAdminSession.ts', 'useAdminSession']
]) {
  test(`${label} recovery login sends only the selected proof and creates no session after rejection`, async () => {
    const bodies = []
    let rejected = true
    const exports = loadComposable(relativePath, async (url, options = {}) => {
      if (url.endsWith('/mfa/login')) {
        bodies.push(JSON.parse(JSON.stringify(options.body)))
        if (rejected) throw { data: { error: 'Código inválido' } }
        return { accessToken: 'fixture', user: { id: label } }
      }
      return {}
    })
    const session = exports[exportName]()
    await assert.rejects(session.completeMfaLogin('challenge', '', 'recovery-fixture'))
    assert.equal(session.token.value, '')
    rejected = false
    await session.completeMfaLogin('challenge', 'stale-totp', 'recovery-fixture')
    assert.deepEqual(bodies, [
      { challengeToken: 'challenge', recoveryCode: 'recovery-fixture' },
      { challengeToken: 'challenge', recoveryCode: 'recovery-fixture' }
    ])
    assert.equal(session.user.value.id, label)
  })

  test(`${label} removes a lost authenticator only with an explicit recovery opt-in and returns the server confirmation`, async () => {
    const bodies = []
    const exports = loadComposable(relativePath, async (url, options = {}) => {
      if (!url.endsWith('/mfa/login')) return {}
      const body = JSON.parse(JSON.stringify(options.body))
      bodies.push(body)
      return { accessToken: 'fixture', user: { id: label }, mfaReset: Boolean(body.resetMfa) }
    })
    const session = exports[exportName]()
    assert.equal((await session.completeMfaLogin('challenge', '', 'reserve')).mfaReset, false)
    assert.equal((await session.completeMfaLogin('challenge', '123456', '', true)).mfaReset, false)
    const result = await session.completeMfaLogin('challenge', '', 'reserve', true)
    assert.equal(result.mfaReset, true)
    assert.equal(result.user.id, label)
    assert.deepEqual(bodies, [
      { challengeToken: 'challenge', recoveryCode: 'reserve' },
      { challengeToken: 'challenge', code: '123456' },
      { challengeToken: 'challenge', recoveryCode: 'reserve', resetMfa: true }
    ])
  })
}

test('recovery generation returns the one-time response without adding codes to shared auth state', async () => {
  const fixture = { codes: ['reserve-fixture'], remaining: 1, expiresAt: '2027-12-11T12:00:00Z' }
  const { useAuth } = loadComposable('../app/composables/useAuth.ts', async (url, options = {}) => {
    assert.match(url, /\/api\/auth\/mfa\/recovery-codes$/)
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(JSON.stringify(options.body)), { code: '123456' })
    return fixture
  })
  const auth = useAuth()
  assert.equal(await auth.generateMfaRecoveryCodes('123456'), fixture)
  assert.equal(JSON.stringify(auth).includes('reserve-fixture'), false)
})

test('MFA disable passes a separate unused recovery code to the API', async () => {
  const { useAuth } = loadComposable('../app/composables/useAuth.ts', async (url, options = {}) => {
    assert.match(url, /\/api\/auth\/mfa\/disable$/)
    assert.deepEqual(JSON.parse(JSON.stringify(options.body)), { currentPassword: '', code: '', recoveryCode: 'unused-fixture' })
    return { status: 'disabled' }
  })
  assert.equal((await useAuth().disableMfa('', '', 'unused-fixture')).status, 'disabled')
})

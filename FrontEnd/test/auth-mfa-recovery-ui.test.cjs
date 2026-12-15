const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { compile } = require('@vue/compiler-dom')
const { renderToString } = require('@vue/server-renderer')

function execute(script, context) {
  const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  vm.runInNewContext(compiled, context)
  return context.page
}

for (const admin of [false, true]) {
  const label = admin ? 'admin' : 'customer'
  test(`${label} login clears proof on method switch, cancellation and rejected recovery`, async () => {
    const file = admin ? '../../AdminFrontEnd/app/pages/login/index.vue' : '../app/pages/login/index.vue'
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
    const calls = []
    const session = { ready: vue.ref(true), tenantDeletionCancelled: vue.ref(false), completeMfaLogin: async (...args) => { calls.push(args); throw { data: { error: 'Código inválido' } } } }
    const expose = admin ? '{ challenge, code, useRecoveryCode, resetLostAuthenticator, error, emailInput, switchMfaMethod, cancelMfa, submit }' : '{ challenge: mfaChallenge, code: mfaCode, useRecoveryCode, resetLostAuthenticator, error, emailInput, switchMfaMethod, cancelMfa, submit }'
    const page = execute(`${source}\nglobalThis.page = ${expose}`, {
      ...vue, onMounted() {}, definePageMeta() {}, useAdminSession: () => session, useAuth: () => session,
      useUi: () => ({ notify() {} }), useRuntimeConfig: () => ({ public: {} }), navigateTo() {}
    })
    let focusCount = 0
    assert.equal(page.resetLostAuthenticator.value, false)
    page.emailInput.value = { focus: () => { focusCount++ } }
    page.challenge.value = 'challenge-fixture'
    page.code.value = '123456'
    await page.switchMfaMethod()
    assert.equal(page.useRecoveryCode.value, true)
    assert.equal(page.code.value, '')
    page.code.value = 'reserve-fixture'
    await page.submit()
    assert.deepEqual(calls, [['challenge-fixture', '', 'reserve-fixture', false]])
    assert.equal(page.challenge.value, '')
    assert.equal(page.code.value, '')
    assert.equal(page.useRecoveryCode.value, false)
    assert.equal(page.resetLostAuthenticator.value, false)
    assert.match(page.error.value, /novamente/)
    assert.equal(focusCount, 1, 'Rejected MFA returns focus after restoring the login form')
    page.challenge.value = 'new-challenge'
    page.code.value = 'private-value'
    page.useRecoveryCode.value = true
    page.resetLostAuthenticator.value = true
    await page.cancelMfa()
    assert.equal(page.challenge.value, '')
    assert.equal(page.code.value, '')
    assert.equal(page.useRecoveryCode.value, false)
    assert.equal(page.resetLostAuthenticator.value, false)
    assert.equal(focusCount, 2, 'Cancelling MFA restores email focus')
  })

  for (const confirmed of [false, true]) {
    test(`${label} reset recovery uses server confirmation (${confirmed}) for success and destination`, async () => {
      const file = admin ? '../../AdminFrontEnd/app/pages/login/index.vue' : '../app/pages/login/index.vue'
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
      const calls = []; const navigations = []; const messages = []
      const session = { ready: vue.ref(true), tenantDeletionCancelled: vue.ref(false), completeMfaLogin: async (...args) => { calls.push(args); return { user: { id: 'fixture' }, mfaReset: confirmed, adminAuthorized: true } } }
      const expose = admin ? '{ challenge, code, useRecoveryCode, resetLostAuthenticator, mfaResetCompleted, recoverySuccess, switchMfaMethod, submit }' : '{ challenge: mfaChallenge, code: mfaCode, useRecoveryCode, resetLostAuthenticator, switchMfaMethod, submit }'
      const page = execute(`${source}\nglobalThis.page = ${expose}`, {
        ...vue, onMounted() {}, definePageMeta() {}, useAdminSession: () => session, useAuth: () => session,
        useUi: () => ({ notify: message => messages.push(message) }), useRuntimeConfig: () => ({ public: {} }), navigateTo: destination => navigations.push(destination)
      })
      let focusCount = 0
      if (admin) page.recoverySuccess.value = { focus: () => { focusCount++ } }
      page.challenge.value = 'last-code-challenge'
      page.useRecoveryCode.value = true
      page.resetLostAuthenticator.value = true
      await page.switchMfaMethod()
      assert.equal(page.resetLostAuthenticator.value, false, 'Method change discards a previous removal opt-in')
      await page.switchMfaMethod()
      page.code.value = 'last-reserve-fixture'
      page.resetLostAuthenticator.value = true
      await page.submit()
      assert.deepEqual(calls, [['last-code-challenge', '', 'last-reserve-fixture', true]])
      assert.equal(page.resetLostAuthenticator.value, false)
      if (admin) {
        assert.equal(page.mfaResetCompleted.value, confirmed)
        assert.deepEqual(navigations, confirmed ? [] : ['/'])
        assert.equal(focusCount, confirmed ? 1 : 0)
      } else {
        assert.deepEqual(navigations, [confirmed ? '/configuracoes/seguranca' : '/'])
        assert.equal(messages.some(message => message.includes('foram removidos')), confirmed)
      }
    })
  }
}

test('admin shows confirmed removal without administrative access and returns focus to a clean login', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../AdminFrontEnd/app/pages/login/index.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const navigations = []
  const page = execute(`${source}\nglobalThis.page = { challenge, code, password, useRecoveryCode, resetLostAuthenticator, mfaResetCompleted, adminAccessConfirmed, recoverySuccess, emailInput, error, returnToLogin, submit }`, {
    ...vue, onMounted() {}, useAdminSession: () => ({ completeMfaLogin: async () => ({ mfaReset: true, adminAuthorized: false }) }),
    navigateTo: destination => navigations.push(destination)
  })
  let confirmationFocus = 0
  let emailFocus = 0
  page.recoverySuccess.value = { focus: () => { confirmationFocus++ } }
  page.emailInput.value = { focus: () => { emailFocus++ } }
  page.challenge.value = 'challenge'
  page.password.value = 'private-password'
  page.code.value = 'private-reserve'
  page.useRecoveryCode.value = true
  page.resetLostAuthenticator.value = true
  await page.submit()
  assert.equal(page.mfaResetCompleted.value, true)
  assert.equal(page.adminAccessConfirmed.value, false)
  assert.equal(page.error.value, '')
  assert.equal(page.challenge.value, '')
  assert.equal(page.code.value, '')
  assert.equal(page.password.value, '')
  assert.equal(page.resetLostAuthenticator.value, false)
  assert.equal(confirmationFocus, 1)
  assert.deepEqual(navigations, [])
  await page.returnToLogin()
  assert.equal(page.mfaResetCompleted.value, false)
  assert.equal(page.adminAccessConfirmed.value, false)
  assert.equal(emailFocus, 1)
})

for (const adminAccessConfirmed of [false, true]) {
  test(`admin reset confirmation renders the available action for authorized access (${adminAccessConfirmed})`, async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../AdminFrontEnd/app/pages/login/index.vue'), 'utf8')
    const template = source.match(/<template>([\s\S]*)<\/template>\s*<style/)[1]
    const render = new Function('Vue', compile(template, { mode: 'function', prefixIdentifiers: true }).code)(vue)
    const app = vue.createSSRApp({
      data: () => ({ mfaResetCompleted: true, adminAccessConfirmed, submit() {}, returnToLogin() {} }), render,
      components: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }
    })
    const html = await renderToString(app)
    assert.match(html, /Autenticador removido/)
    assert.match(html, /verificação em duas etapas está desativada/)
    assert.equal(html.includes('Continuar para a administração'), adminAccessConfirmed)
    assert.equal(html.includes('href="/"'), adminAccessConfirmed)
    assert.equal(html.includes('Voltar ao login'), !adminAccessConfirmed)
    assert.equal(html.includes('não foi possível confirmar o acesso'), !adminAccessConfirmed)
    assert.doesNotMatch(html, /Não foi possível confirmar o código|O acesso foi confirmado/)
  })
}

function loadSecurity({ generate = async () => ({ codes: ['reserve-fixture'], remaining: 1, expiresAt: '2027-12-11T12:00:00Z' }), confirm = () => true } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../app/components/configuracoes/ConfiguracoesPage.vue'), 'utf8')
  const declarations = source.slice(source.indexOf('const mfaLoading ='), source.indexOf('const deletingTenant ='))
  const actions = source.slice(source.indexOf('const turnOffMfa ='), source.indexOf('const copyMfaSecret ='))
  const cleanupWatch = source.match(/watch\(active, \(tab\) => \{ if \(tab !== 'Seguranca'\) clearMfaSecrets\(\) \}, \{ flush: 'sync' \}\)/)[0]
  let unmount
  const calls = []
  const messages = []
  const page = execute(`${declarations}\n${actions}\n${cleanupWatch}\nglobalThis.page = { active, mfaEnabled, mfaLoading, mfaRecoveryStatus, mfaRecoveryCodes, mfaRecoveryCode, mfaDisableRecoveryCode, generateMfaRecoveryCodes, hideMfaRecoveryCodes, clearMfaSecrets, turnOffMfa }`, {
    ...vue, active: vue.ref('Seguranca'), onBeforeUnmount: fn => { unmount = fn }, window: { confirm }, notify: message => messages.push(message),
    auth: { generateMfaRecoveryCodes: generate, disableMfa: async (...args) => calls.push(args) }
  })
  return { page, calls, messages, unmount }
}

test('security requires authenticator proof, confirms renewal and clears one-time codes on hide', async () => {
  let confirms = 0
  let generates = 0
  const fixture = { codes: ['reserve-fixture'], remaining: 1, expiresAt: '2027-12-11T12:00:00Z' }
  const { page, messages } = loadSecurity({ generate: async () => { generates++; return fixture }, confirm: () => { confirms++; return false } })
  await page.generateMfaRecoveryCodes()
  assert.equal(generates, 0)
  page.mfaRecoveryCode.value = '123456'
  await page.generateMfaRecoveryCodes()
  assert.equal(generates, 1)
  assert.deepEqual(Array.from(page.mfaRecoveryCodes.value), fixture.codes)
  assert.equal(page.mfaRecoveryCode.value, '')
  page.hideMfaRecoveryCodes()
  assert.equal(page.mfaRecoveryCodes.value.length, 1, 'Cancelling hide preserves the only displayed copy')
  page.mfaRecoveryCode.value = '123456'
  await page.generateMfaRecoveryCodes()
  assert.equal(generates, 1, 'Cancelling regeneration preserves old codes')
  assert.equal(confirms, 2)
  assert.equal(messages.some(message => message.includes('reserve-fixture')), false)
  page.clearMfaSecrets()
  assert.equal(page.mfaRecoveryCodes.value.length, 0)
})

test('leaving the screen while generation is pending cannot reveal the response later', async () => {
  let resolve
  let attempts = 0
  const { page, unmount } = loadSecurity({ generate: () => { attempts++; return new Promise(done => { resolve = done }) } })
  page.mfaRecoveryCode.value = '123456'
  const pending = page.generateMfaRecoveryCodes()
  await page.generateMfaRecoveryCodes()
  assert.equal(attempts, 1)
  unmount()
  resolve({ codes: ['private-fixture'], remaining: 1, expiresAt: '2027-12-11T12:00:00Z' })
  await pending
  assert.equal(page.mfaRecoveryCodes.value.length, 0)
  assert.equal(page.mfaRecoveryCode.value, '')
  assert.equal(page.mfaLoading.value, false)
})

test('changing settings tab clears displayed recovery codes and confirmation fields immediately', () => {
  const { page } = loadSecurity()
  page.mfaRecoveryCodes.value = ['private-fixture']
  page.mfaRecoveryCode.value = '123456'
  page.mfaDisableRecoveryCode.value = 'unused-fixture'
  page.active.value = 'Empresa'
  assert.equal(page.mfaRecoveryCodes.value.length, 0)
  assert.equal(page.mfaRecoveryCode.value, '')
  assert.equal(page.mfaDisableRecoveryCode.value, '')
})

test('a distinct unused recovery code can disable MFA and removes generated codes from the screen', async () => {
  const { page, calls } = loadSecurity()
  page.mfaEnabled.value = true
  page.mfaDisableRecoveryCode.value = 'unused-fixture'
  page.mfaRecoveryCodes.value = ['private-fixture']
  await page.turnOffMfa()
  assert.deepEqual(calls, [['', '', 'unused-fixture']])
  assert.equal(page.mfaEnabled.value, false)
  assert.equal(page.mfaDisableRecoveryCode.value, '')
  assert.equal(page.mfaRecoveryCodes.value.length, 0)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

process.env.DATABASE_URL = ''
process.env.AUTH_SECRET = 'local-test-auth-secret-32-characters-long'
process.env.GOOGLE_CLIENT_ID = 'local-client.example.test'
process.env.AUTH_REQUIRE_MFA_FOR_PRIVILEGED = 'true'

const { registerUser, loginOrRegisterGoogleUser, enableUserMfa, isUserMfaEnabled, createSession } = await import('../src/repositories/authRepository.js')
const { createToken } = await import('../src/auth/token.js')
const { createTotpCode } = await import('../src/services/mfa.js')
const { handleGoogleLogin, handleLogin, handleMfaLogin, handleMfaSetup, handleMfaEnable, handleMfaDisable } = await import('../src/routes/auth.js')

const request = (body, headers = {}) => Object.assign(Readable.from([JSON.stringify(body)]), { headers, socket: { remoteAddress: '127.0.0.1' } })
const response = () => ({
  writeHead(status, headers) { this.status = status; this.headers = headers },
  end(body) { this.body = JSON.parse(String(body)) }
})

test('Google requires the configured MFA challenge before issuing a session', async () => {
  const email = 'google-mfa-owner@example.test'
  const user = await registerUser({ name: 'Conta', company: 'Empresa', email, password: 'SenhaForte1!' })
  const secret = 'JBSWY3DPEHPK3PXP'
  await enableUserMfa(user.id, secret, createTotpCode(secret))
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ aud: process.env.GOOGLE_CLIENT_ID, iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 300, email_verified: 'true', email, sub: 'google-owner', name: 'Conta' }) })
  try {
    const result = response()
    await handleGoogleLogin(request({ credential: 'fixture' }), result)
    assert.equal(result.status, 202)
    assert.equal(result.body.mfaRequired, true)
    assert.ok(result.body.challengeToken)
    assert.equal(result.body.accessToken, undefined)
    assert.equal(result.headers['Set-Cookie'], undefined)
    const completed = response()
    await handleMfaLogin(request({ challengeToken: result.body.challengeToken, code: createTotpCode(secret) }), completed)
    assert.equal(completed.status, 200)
    assert.ok(completed.body.accessToken)
    await assert.rejects(handleMfaLogin(request({ challengeToken: result.body.challengeToken, code: createTotpCode(secret) }), response()))
  } finally { globalThis.fetch = originalFetch }
})

test('an existing MFA authenticator cannot be replaced by an active session alone', async () => {
  const user = await registerUser({ name: 'Outra conta', company: 'Empresa', email: 'mfa-replace@example.test', password: 'SenhaForte1!' })
  const first = 'JBSWY3DPEHPK3PXP'
  const replacement = 'KRUGS4ZANFZSAYJA'
  await enableUserMfa(user.id, first, createTotpCode(first))
  await assert.rejects(enableUserMfa(user.id, replacement, createTotpCode(replacement)), /MFA.*ativado/)
})

test('Google-only account can disable MFA with a valid current authenticator code', async t => {
  // Freeze the clock so the invalid and other-account codes cannot randomly
  // coincide with a valid code in the accepted TOTP drift window.
  t.mock.timers.enable({ apis: ['Date'], now: 1800000015000 })
  const { user } = await loginOrRegisterGoogleUser({ subject: 'google-mfa-disable', email: 'google-mfa-disable@example.test', name: 'Conta Google', company: 'Empresa' })
  const secret = 'JBSWY3DPEHPK3PXP'
  await enableUserMfa(user.id, secret, createTotpCode(secret))
  const session = await createSession(user)
  const headers = { authorization: `Bearer ${createToken(user, session)}` }

  const missing = response()
  await handleMfaDisable(request({}, headers), missing)
  assert.equal(missing.status, 400)
  assert.equal(await isUserMfaEnabled(user.id), true)

  const invalid = response()
  await handleMfaDisable(request({ code: '000000' }, headers), invalid)
  assert.equal(invalid.status, 400)
  assert.equal(await isUserMfaEnabled(user.id), true)

  const otherAccount = await loginOrRegisterGoogleUser({ subject: 'google-mfa-other', email: 'google-mfa-other@example.test', name: 'Outra conta Google', company: 'Empresa' })
  const otherSecret = 'KRUGS4ZANFZSAYJA'
  await enableUserMfa(otherAccount.user.id, otherSecret, createTotpCode(otherSecret))
  const otherAccountCode = createTotpCode(otherSecret)
  assert.notEqual(otherAccountCode, createTotpCode(secret))
  const wrongAccountProof = response()
  await handleMfaDisable(request({ code: otherAccountCode }, headers), wrongAccountProof)
  assert.equal(wrongAccountProof.status, 400)
  assert.equal(await isUserMfaEnabled(user.id), true)

  const disabled = response()
  await handleMfaDisable(request({ code: createTotpCode(secret) }, headers), disabled)
  assert.equal(disabled.status, 200)
  assert.equal(await isUserMfaEnabled(user.id), false)
})

test('password login still issues a challenge for an owner with MFA', async () => {
  const email = 'password-mfa-owner@example.test'
  const user = await registerUser({ name: 'Conta', company: 'Empresa', email, password: 'SenhaForte1!' })
  const secret = 'JBSWY3DPEHPK3PXP'
  await enableUserMfa(user.id, secret, createTotpCode(secret))
  const result = response()
  await handleLogin(request({ email, password: 'SenhaForte1!' }), result)
  assert.equal(result.status, 202)
  assert.equal(result.body.mfaRequired, true)
  assert.equal(result.body.accessToken, undefined)
  const invalid = response()
  await handleMfaLogin(request({ challengeToken: result.body.challengeToken, code: 'invalid' }), invalid)
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.accessToken, undefined)
})

test('Google login without MFA retains its existing successful session contract', async () => {
  const email = 'google-no-mfa@example.test'
  await registerUser({ name: 'Conta', company: 'Empresa', email, password: 'SenhaForte1!' })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ aud: process.env.GOOGLE_CLIENT_ID, iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 300, email_verified: 'true', email, sub: 'google-no-mfa', name: 'Conta' }) })
  try {
    const result = response()
    await handleGoogleLogin(request({ credential: 'fixture' }), result)
    assert.equal(result.status, 200)
    assert.ok(result.body.accessToken)
    assert.match(result.headers['Set-Cookie'], /HttpOnly/)
  } finally { globalThis.fetch = originalFetch }
})

test('platform superadmin can manage MFA regardless of tenant role while ordinary member is denied', async () => {
  const user = await registerUser({ name: 'Admin', company: 'Empresa', email: 'platform-mfa@example.test', password: 'SenhaForte1!' })
  const session = await createSession(user)
  const platformUser = { ...user, role: 'usuario', platformRole: 'platform_super_admin' }
  const headers = { authorization: `Bearer ${createToken(platformUser, session)}` }
  const setup = response()
  await handleMfaSetup(request({}, headers), setup)
  assert.equal(setup.status, 200)
  const enabled = response()
  await handleMfaEnable(request({ secret: setup.body.secret, code: createTotpCode(setup.body.secret) }, headers), enabled)
  assert.equal(enabled.status, 200)
  const disabled = response()
  await handleMfaDisable(request({ currentPassword: 'SenhaForte1!' }, headers), disabled)
  assert.equal(disabled.status, 200)
  const memberHeaders = { authorization: `Bearer ${createToken({ ...platformUser, platformRole: '' }, session)}` }
  const denied = response()
  await handleMfaSetup(request({}, memberHeaders), denied)
  assert.equal(denied.status, 403)
  const deniedDisable = response()
  await handleMfaDisable(request({ code: createTotpCode('JBSWY3DPEHPK3PXP') }, memberHeaders), deniedDisable)
  assert.equal(deniedDisable.status, 403)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

process.env.DATABASE_URL = ''
process.env.AUTH_SECRET = 'local-mfa-recovery-secret-32-characters'
process.env.AUTH_REQUIRE_MFA_FOR_PRIVILEGED = 'true'
const repository = await import('../src/repositories/authRepository.js')
const routes = await import('../src/routes/auth.js')
const { createToken } = await import('../src/auth/token.js')
const { createTotpCode } = await import('../src/services/mfa.js')
const { enterRequest } = await import('../src/http/rateLimit.js')
const { env } = await import('../src/config/env.js')
const secret = 'JBSWY3DPEHPK3PXP'
let next = 0
const request = (body, headers = {}) => Object.assign(Readable.from([JSON.stringify(body)]), { headers, socket: { remoteAddress: '127.0.0.1' } })
const response = () => ({ writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = JSON.parse(String(body)) } })
const fixture = async () => {
  const { user } = await repository.loginOrRegisterGoogleUser({ subject: `recovery-${++next}`, email: `recovery-${next}@example.test`, name: 'Fixture' })
  await repository.enableUserMfa(user.id, secret, createTotpCode(secret))
  const session = await repository.createSession(user)
  return { user, headers: { authorization: `Bearer ${createToken(user, session)}` } }
}
const issue = async headers => {
  const res = response()
  await routes.handleMfaRecoveryCodes(request({ code: createTotpCode(secret) }, headers), res)
  assert.equal(res.status, 200)
  return res
}

test('issuance requires authentication, privileged role and active authenticator proof; status contains no secrets', async () => {
  const { user, headers } = await fixture()
  const unauthenticated = response()
  await routes.handleMfaRecoveryCodes(request({}), unauthenticated)
  assert.equal(unauthenticated.status, 401)
  const denied = response()
  await routes.handleMfaRecoveryCodes(request({}, headers), denied)
  assert.equal(denied.status, 400)
  const memberSession = await repository.createSession(user)
  const memberHeaders = { authorization: `Bearer ${createToken({ ...user, role: 'usuario' }, memberSession)}` }
  const member = response()
  await routes.handleMfaRecoveryCodes(request({ code: createTotpCode(secret) }, memberHeaders), member)
  assert.equal(member.status, 403)
  const issued = await issue(headers)
  assert.equal(issued.headers['Cache-Control'], 'no-store')
  assert.equal(issued.body.codes.length, 10)
  assert.equal(new Set(issued.body.codes).size, 10)
  assert.ok(issued.body.codes.every(code => /^[a-f0-9]{8}(-[a-f0-9]{8}){3}$/.test(code)))
  assert.ok(Math.abs(new Date(issued.body.expiresAt).getTime() - Date.now() - 365 * 86400000) < 2000)
  const status = response()
  await routes.handleMfaStatus(request({}, headers), status)
  assert.deepEqual(status.body, { enabled: true, recoveryCodes: { remaining: 10, expiresAt: issued.body.expiresAt } })
  assert.equal(status.headers['Cache-Control'], 'no-store')
})

test('recovery login needs first-factor challenge, is single use and supports later Google-only MFA replacement', async () => {
  const { user, headers } = await fixture()
  const { body: { codes } } = await issue(headers)
  await assert.rejects(routes.handleMfaLogin(request({ recoveryCode: codes[0] }), response()))
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  const success = response()
  await routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode: codes[0].toUpperCase() }), success)
  assert.equal(success.status, 200)
  assert.equal(success.body.recoveryCodeUsed, true)
  assert.ok(success.headers['Set-Cookie'])
  await assert.rejects(routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode: codes[1] }), response()))
  const replay = await repository.createMfaChallenge(user.id, user.tokenVersion)
  const denied = response()
  await routes.handleMfaLogin(request({ challengeToken: replay.token, recoveryCode: codes[0] }), denied)
  assert.equal(denied.status, 400)
  const disabled = response()
  await routes.handleMfaDisable(request({ recoveryCode: codes[1] }, { authorization: `Bearer ${success.body.accessToken}` }), disabled)
  assert.equal(disabled.status, 200)
  assert.equal(await repository.isUserMfaEnabled(user.id), false)
  await repository.enableUserMfa(user.id, secret, createTotpCode(secret))
  const nextChallenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  const oldCode = response()
  await routes.handleMfaLogin(request({ challengeToken: nextChallenge.token, recoveryCode: codes[2] }), oldCode)
  assert.equal(oldCode.status, 400)
})

test('rotation invalidates the old lot, rejects another account and does not consume a code on failure', async () => {
  const { user, headers } = await fixture()
  const old = (await issue(headers)).body.codes
  const current = (await issue(headers)).body.codes
  for (const recoveryCode of [old[0], (await issue((await fixture()).headers)).body.codes[0]]) {
    const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
    const denied = response()
    await routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode }), denied)
    assert.equal(denied.status, 400)
  }
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  await assert.rejects(repository.completeMfaLogin({ challengeToken: challenge.token, recoveryCode: current[0] }, async () => { throw new Error('fixture session failure') }), /fixture session failure/)
  const success = response()
  await routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode: current[0] }), success)
  assert.equal(success.status, 200)
})

test('recovery issuance uses the authentication rate-limit budget', async () => {
  const req = { headers: {}, socket: { remoteAddress: '127.0.88.31' } }
  for (let i = 0; i < env.rateLimitAuthMaxRequests; i++) {
    const allowed = await enterRequest(req, '/api/auth/mfa/recovery-codes')
    assert.equal(allowed.allowed, true)
    allowed.release()
  }
  assert.equal((await enterRequest(req, '/api/auth/login')).status, 429)
  const general = await enterRequest(req, '/api/products')
  assert.equal(general.allowed, true)
  general.release()
})

test('one invalid proof exhausts the challenge without consuming a valid recovery code', async () => {
  const { user, headers } = await fixture()
  const codes = (await issue(headers)).body.codes
  for (const proof of [{ code: 'invalid' }, { recoveryCode: 'invalid' }, { code: createTotpCode(secret), recoveryCode: codes[0] }, { code: createTotpCode(secret), resetMfa: true }]) {
    const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
    const denied = response()
    await routes.handleMfaLogin(request({ challengeToken: challenge.token, ...proof }), denied)
    assert.equal(denied.status, 400)
    await assert.rejects(routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode: codes[0] }), response()), /Token invalido/)
    assert.equal(await repository.isUserMfaEnabled(user.id), true)
  }
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  const success = response()
  await routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode: codes[0] }), success)
  assert.equal(success.status, 200)
})

test('the last recovery code can explicitly reset the authenticator in the same login', async () => {
  const { user, headers } = await fixture()
  const codes = (await issue(headers)).body.codes
  for (const recoveryCode of codes.slice(0, -1)) {
    const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
    const success = response()
    await routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode }), success)
    assert.equal(success.status, 200)
    assert.equal(success.body.mfaReset, undefined)
  }
  assert.equal((await repository.userMfaRecoveryStatus(user)).remaining, 1)
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  const success = response()
  await routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode: codes.at(-1), resetMfa: true }), success)
  assert.equal(success.status, 200)
  assert.equal(success.body.mfaReset, true)
  assert.equal(await repository.isUserMfaEnabled(user.id), false)
  assert.equal((await repository.userMfaRecoveryStatus(user)).remaining, 0)
  await repository.enableUserMfa(user.id, secret, createTotpCode(secret))
  assert.equal(await repository.isUserMfaEnabled(user.id), true)
})

test('concurrent recovery use creates only one session and expired codes cannot authenticate', async t => {
  const { user, headers } = await fixture()
  const codes = (await issue(headers)).body.codes
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  const responses = [response(), response()]
  await Promise.allSettled(responses.map(res => routes.handleMfaLogin(request({ challengeToken: challenge.token, recoveryCode: codes[0] }), res)))
  assert.equal(responses.filter(res => res.status === 200).length, 1)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 366 * 86400000 })
  const expired = await repository.createMfaChallenge(user.id, user.tokenVersion)
  const denied = response()
  await routes.handleMfaLogin(request({ challengeToken: expired.token, recoveryCode: codes[1] }), denied)
  assert.equal(denied.status, 400)
})

test('password reset and password change invalidate previously issued MFA challenges without spending recovery codes', async () => {
  for (const action of ['reset', 'change']) {
    const { user, headers } = await fixture()
    const codes = (await issue(headers)).body.codes
    const before = await repository.resetUserPassword(user.id, 'OriginalPassword123!')
    const challenge = await repository.createMfaChallenge(before.id, before.tokenVersion)
    if (action === 'reset') await repository.resetUserPassword(user.id, 'ReplacementPassword123!')
    else await repository.changeUserPassword(user, { currentPassword: 'OriginalPassword123!', newPassword: 'ReplacementPassword123!' })
    for (const proof of [{ code: createTotpCode(secret) }, { recoveryCode: codes[0], resetMfa: true }]) {
      const denied = response()
      await assert.rejects(routes.handleMfaLogin(request({ challengeToken: challenge.token, ...proof }), denied), /Token invalido/)
      assert.equal(denied.status, undefined)
      assert.equal(denied.headers?.['Set-Cookie'], undefined)
    }
    assert.equal(await repository.isUserMfaEnabled(user.id), true)
    assert.equal((await repository.userMfaRecoveryStatus(user)).remaining, 10)
    const current = await repository.findActiveUserById(user.id)
    const fresh = await repository.createMfaChallenge(current.id, current.tokenVersion)
    const success = response()
    await routes.handleMfaLogin(request({ challengeToken: fresh.token, recoveryCode: codes[0] }), success)
    assert.equal(success.status, 200)
  }
})

test('a first factor verified before password reset cannot issue a challenge for the new credential version', async () => {
  const { user } = await fixture()
  await repository.resetUserPassword(user.id, 'OriginalPassword123!')
  const authenticated = await repository.loginUser({ email: user.email, password: 'OriginalPassword123!' })
  await repository.resetUserPassword(user.id, 'ReplacementPassword123!')
  await assert.rejects(repository.createMfaChallenge(authenticated.id, authenticated.tokenVersion), /Token invalido/)
  const current = await repository.loginUser({ email: user.email, password: 'ReplacementPassword123!' })
  const fresh = await repository.createMfaChallenge(current.id, current.tokenVersion)
  const success = response()
  await routes.handleMfaLogin(request({ challengeToken: fresh.token, code: createTotpCode(secret) }), success)
  assert.equal(success.status, 200)
})

test('challenge issuance requires an explicit non-negative credential version', async () => {
  const { user } = await fixture()
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  for (const version of [undefined, null, -1, NaN, 0.5, '0']) {
    await assert.rejects(repository.createMfaChallenge(user.id, version), /Token invalido/)
  }
  const success = response()
  await routes.handleMfaLogin(request({ challengeToken: challenge.token, code: createTotpCode(secret) }), success)
  assert.equal(success.status, 200)
})

test('credential version in a challenge cannot be upgraded by changing its suffix', async () => {
  const { user } = await fixture()
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  await repository.resetUserPassword(user.id, 'ReplacementPassword123!')
  const tampered = challenge.token.replace(/\.\d+$/, '.1')
  await assert.rejects(routes.handleMfaLogin(request({ challengeToken: tampered, code: createTotpCode(secret) }), response()), /Token invalido/)
  const legacy = await repository.createAuthEmailToken(user.id, 'mfa_login')
  await assert.rejects(routes.handleMfaLogin(request({ challengeToken: legacy.token, code: createTotpCode(secret) }), response()), /Token invalido/)
})

test('password reset waits for an in-flight memory MFA callback then revokes its session', async () => {
  const { user } = await fixture()
  const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const observed = new Promise(resolve => { entered = resolve })
  const pending = repository.completeMfaLogin({ challengeToken: challenge.token, code: createTotpCode(secret) }, async current => {
    entered()
    await gate
    return repository.createSession(current)
  })
  let reset
  try {
    await observed
    reset = repository.resetUserPassword(user.id, 'ReplacementPassword123!')
    release()
    const session = await pending
    await reset
    assert.equal(await repository.validateAccessPayload({ sub: user.id, tenantId: user.tenantId, sid: session.sessionId, tokenVersion: user.tokenVersion }), null)
    await assert.rejects(repository.rotateRefreshToken(session.refreshToken), /Refresh token reutilizado/)
  } finally { release(); await Promise.allSettled([pending, reset]) }
})

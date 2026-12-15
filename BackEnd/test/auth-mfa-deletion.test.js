import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'

process.env.DATABASE_URL = ''
process.env.AUTH_SECRET = 'local-test-auth-secret-32-characters-long'
const { registerUser, enableUserMfa, createMfaChallenge, listUserSessions, createSession } = await import('../src/repositories/authRepository.js')
const { createTotpCode } = await import('../src/services/mfa.js')
const key = 'authMfaDeletionFixture'
globalThis[key] = { calls: 0, fail: false }
const fakeDeletion = `export const cancelTenantDeletionOnLogin = async () => { globalThis.${key}.calls++; if (globalThis.${key}.fail) throw new Error('fixture cancellation failure'); return true }; export const requestTenantDeletion = async () => {}`
const fakeUrl = `data:text/javascript;base64,${Buffer.from(fakeDeletion).toString('base64')}`
const routeUrl = new URL('../src/routes/auth.js', import.meta.url)
const source = (await readFile(routeUrl, 'utf8')).replace(/from (['"])(\.[^'"]+)\1/g, (_, quote, specifier) => `from ${quote}${specifier === '../services/tenantDeletion.js' ? fakeUrl : new URL(specifier, routeUrl).href}${quote}`)
const { handleMfaLogin } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
const response = () => ({ writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = JSON.parse(String(body)) } })
const request = body => Object.assign(Readable.from([JSON.stringify(body)]), { headers: {}, socket: { remoteAddress: '127.0.0.1' } })

test('successful MFA login cancels a pending deletion after authentication', async () => {
  const user = await registerUser({ name: 'Conta', company: 'Empresa', email: 'mfa-deletion@example.test', password: 'SenhaForte1!' })
  const secret = 'JBSWY3DPEHPK3PXP'
  await enableUserMfa(user.id, secret, createTotpCode(secret))
  const challenge = await createMfaChallenge(user.id, user.tokenVersion)
  const result = response()
  await handleMfaLogin(request({ challengeToken: challenge.token, code: createTotpCode(secret) }), result)
  assert.equal(result.status, 200)
  assert.equal(globalThis[key].calls, 1)
  assert.equal(result.body.deletionCancelled, true)
})

test('failed cancellation does not leave a new session or revoke an existing one', async () => {
  const user = await registerUser({ name: 'Falha', company: 'Empresa', email: 'mfa-failure@example.test', password: 'SenhaForte1!' })
  const secret = 'JBSWY3DPEHPK3PXP'
  await enableUserMfa(user.id, secret, createTotpCode(secret))
  const existing = await createSession(user)
  const challenge = await createMfaChallenge(user.id, user.tokenVersion)
  const result = response()
  globalThis[key].fail = true
  try {
    await assert.rejects(handleMfaLogin(request({ challengeToken: challenge.token, code: createTotpCode(secret) }), result), /fixture cancellation failure/)
    const sessions = await listUserSessions(user)
    assert.deepEqual(sessions.map(session => session.sessionId), [existing.sessionId])
    assert.equal(result.status, undefined)
  } finally { globalThis[key].fail = false }
})

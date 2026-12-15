import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

process.env.DATABASE_URL = ''
process.env.AUTH_REQUIRE_EMAIL_VERIFICATION = 'true'
process.env.RESEND_API_KEY = 'fixture-only-resend-key'
process.env.EMAIL_FROM = 'Fixture <access@example.test>'
process.env.APP_PUBLIC_URL = 'http://localhost:3000'
process.env.RATE_LIMIT_AUTH_MAX_REQUESTS = '20'
process.env.RATE_LIMIT_MAX_REQUESTS = '1000'

const repository = await import('../src/repositories/authRepository.js')
const { hasDatabase } = await import('../src/db/pool.js')
const { handleRequest } = await import('../src/routes/index.js')
const { enterRequest } = await import('../src/http/rateLimit.js')
const { env } = await import('../src/config/env.js')
assert.equal(hasDatabase, false, 'This fixture must never use a configured database')

let requestNumber = 0
let deliveries
let warnings
const originalFetch = globalThis.fetch
const originalWarn = console.warn
beforeEach(() => {
  deliveries = []
  warnings = []
  globalThis.fetch = async (_url, options) => {
    deliveries.push(JSON.parse(options.body))
    return { ok: true }
  }
  console.warn = (...args) => warnings.push(JSON.stringify(args))
})
afterEach(() => { globalThis.fetch = originalFetch; console.warn = originalWarn })

const request = (path, body, ip = `127.0.0.${++requestNumber}`) => new Promise(resolve => {
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    method: 'POST', url: path, headers: { host: 'localhost' }, socket: { remoteAddress: ip }
  })
  const res = new EventEmitter()
  res.writeHead = function (status, headers) { this.status = status; this.headers = headers }
  res.end = function (body) {
    resolve({ status: this.status, headers: this.headers, body: JSON.parse(String(body)) })
    this.emit('finish')
  }
  void handleRequest(req, res)
})
const signup = email => request('/api/auth/register', { name: 'Fixture', company: 'Fixture', email, password: 'SenhaForte1!' })
const resend = email => request('/api/auth/verify-email/resend', { email })
const verificationToken = delivery => new URL(delivery.text.match(/http:\/\/\S+/)[0]).searchParams.get('token')
const assertAnonymous = response => {
  assert.equal(response.status, 202)
  assert.equal(response.headers['Set-Cookie'], undefined)
  for (const field of ['user', 'token', 'accessToken', 'challengeToken', 'expiresAt', 'cooldown']) assert.equal(response.body[field], undefined)
}

test('pending, confirmed, missing and cooldown requests share the generic anonymous response', async () => {
  const pending = await repository.registerUser({ name: 'Pending', email: 'resend-pending@example.test', password: 'SenhaForte1!' })
  const confirmed = await repository.registerUser({ name: 'Confirmed', email: 'resend-confirmed@example.test', password: 'SenhaForte1!' })
  await repository.markEmailVerified(confirmed.id)
  const sent = await resend('  RESEND-PENDING@EXAMPLE.TEST  ')
  const cooldown = await resend(pending.email)
  const verified = await resend(confirmed.email)
  const missing = await resend('resend-missing@example.test')
  const blank = await resend('')
  for (const response of [sent, cooldown, verified, missing, blank]) {
    assertAnonymous(response)
    assert.deepEqual(response.body, sent.body)
  }
  assert.equal(deliveries.length, 1)
  assert.deepEqual(deliveries[0].to, [pending.email])
  assert.equal((await request('/api/auth/verify-email', { token: verificationToken(deliveries[0]) })).status, 200)
  const afterConfirmation = await resend(pending.email)
  assert.deepEqual(afterConfirmation.body, sent.body)
  assert.equal(deliveries.length, 1)
})

test('initial delivery failure leaves a recoverable pending registration without session or leaked details', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  globalThis.fetch = async () => { throw new Error('private-provider-detail fixture-only-resend-key') }
  const created = await signup('initial-failed@example.test')
  assert.equal(created.status, 202)
  assert.equal(created.body.verificationRequired, true)
  assert.equal(created.headers['Set-Cookie'], undefined)
  assert.equal(created.body.accessToken, undefined)
  assert.doesNotMatch(JSON.stringify(created), /private-provider-detail|fixture-only-resend-key/)
  await assert.rejects(() => repository.loginUser({ email: 'initial-failed@example.test', password: 'SenhaForte1!' }), /Confirme seu e-mail/)
  assert.equal(warnings.length, 1)
  assert.doesNotMatch(warnings.join(), /initial-failed|private-provider-detail|fixture-only-resend-key/)
  globalThis.fetch = async (_url, options) => { deliveries.push(JSON.parse(options.body)); return { ok: true } }
  assertAnonymous(await resend('initial-failed@example.test'))
  assert.equal(deliveries.length, 0, 'failed delivery still reserves the cooldown')
  t.mock.timers.tick(60_001)
  assertAnonymous(await resend('initial-failed@example.test'))
  assert.equal(deliveries.length, 1)
  assert.equal((await request('/api/auth/verify-email', { token: verificationToken(deliveries[0]) })).status, 200)
  assert.ok(await repository.loginUser({ email: 'initial-failed@example.test', password: 'SenhaForte1!' }))
})

test('initial registration reserves the same cooldown and resend does not replace a valid initial link', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const created = await signup('initial-success@example.test')
  assert.equal(created.status, 202)
  assert.equal(created.body.verificationRequired, true)
  assert.equal(created.headers['Set-Cookie'], undefined)
  assert.equal(deliveries.length, 1)
  assertAnonymous(await resend('initial-success@example.test'))
  assert.equal(deliveries.length, 1)
  t.mock.timers.tick(60_001)
  assertAnonymous(await resend('initial-success@example.test'))
  assert.equal(deliveries.length, 2)
  const first = await request('/api/auth/verify-email', { token: verificationToken(deliveries[0]) })
  const second = await request('/api/auth/verify-email', { token: verificationToken(deliveries[1]) })
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(first.headers['Set-Cookie'], undefined)
  assert.equal(second.headers['Set-Cookie'], undefined)
})

test('parallel resends from different IPs reserve at most one message per account and cooldown', { timeout: 5000 }, async () => {
  await repository.registerUser({ name: 'Concurrent', email: 'parallel-resend@example.test', password: 'SenhaForte1!' })
  let releaseDelivery
  let markStarted
  const deliveryStarted = new Promise(resolve => { markStarted = resolve })
  const deliveryBarrier = new Promise(resolve => { releaseDelivery = resolve })
  globalThis.fetch = async (_url, options) => {
    deliveries.push(JSON.parse(options.body))
    markStarted()
    await deliveryBarrier
    return { ok: true }
  }
  const firstAttempt = resend('parallel-resend@example.test')
  await deliveryStarted
  // The reservation must be complete before provider delivery finishes.
  try {
    const otherResponses = await Promise.all(Array.from({ length: 7 }, (_, i) => resend(i % 2 ? '  PARALLEL-RESEND@EXAMPLE.TEST ' : 'parallel-resend@example.test')))
    assert.equal(deliveries.length, 1)
    for (const response of otherResponses) assertAnonymous(response)
  } finally { releaseDelivery() }
  assertAnonymous(await firstAttempt)
})

test('new verification links preserve older valid links, including after failed delivery', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const user = await repository.registerUser({ name: 'Links', email: 'preserved-links@example.test', password: 'SenhaForte1!' })
  const first = await repository.createEmailVerificationToken(user.id)
  t.mock.timers.tick(60_001)
  globalThis.fetch = async () => { throw new Error('private provider response') }
  const failed = await resend(user.email)
  assertAnonymous(failed)
  assert.equal(warnings.length, 1)
  assert.doesNotMatch(warnings[0], /preserved-links|private provider response/)
  assert.equal(await repository.consumeAuthEmailToken(first.token, 'verify_email'), user.id)
  assert.equal(await repository.createEmailVerificationToken(user.id), null, 'consumed tokens still count for cooldown')
  t.mock.timers.tick(60_001)
  const second = await repository.createEmailVerificationToken(user.id)
  t.mock.timers.tick(60_001)
  const third = await repository.createEmailVerificationToken(user.id)
  assert.equal(await repository.consumeAuthEmailToken(second.token, 'verify_email'), user.id)
  assert.equal(await repository.consumeAuthEmailToken(third.token, 'verify_email'), user.id)
  await assert.rejects(() => repository.consumeAuthEmailToken(third.token, 'verify_email'), /Token invalido/)
})

test('expired verification link can be replaced without changing reset and MFA token semantics', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const user = await repository.registerUser({ name: 'Expiry', email: 'expired-resend@example.test', password: 'SenhaForte1!' })
  const expired = await repository.createEmailVerificationToken(user.id)
  t.mock.timers.tick(15 * 60_000 + 1)
  await assert.rejects(() => repository.consumeAuthEmailToken(expired.token, 'verify_email'), /Token invalido/)
  const replacement = await repository.createEmailVerificationToken(user.id)
  assert.equal(await repository.consumeAuthEmailToken(replacement.token, 'verify_email'), user.id)
  for (const purpose of ['reset_password', 'mfa_login']) {
    const old = await repository.createAuthEmailToken(user.id, purpose)
    const current = await repository.createAuthEmailToken(user.id, purpose)
    await assert.rejects(() => repository.consumeAuthEmailToken(old.token, purpose), /Token invalido/)
    assert.equal(await repository.consumeAuthEmailToken(current.token, purpose), user.id)
  }
})

test('resend consumes the same IP auth budget as login instead of the general API budget', async () => {
  const req = { headers: {}, socket: { remoteAddress: '127.0.99.99' } }
  for (let i = 0; i < env.rateLimitAuthMaxRequests; i++) {
    const allowed = await enterRequest(req, '/api/auth/verify-email/resend')
    assert.equal(allowed.allowed, true)
    allowed.release()
  }
  assert.equal((await enterRequest(req, '/api/auth/login')).status, 429)
  const general = await enterRequest(req, '/api/products')
  assert.equal(general.allowed, true)
  general.release()
})

test('MFA disable consumes the authentication rate-limit budget', async () => {
  const req = { headers: {}, socket: { remoteAddress: '127.0.99.98' } }
  for (let i = 0; i < env.rateLimitAuthMaxRequests; i++) {
    const allowed = await enterRequest(req, '/api/auth/mfa/disable')
    assert.equal(allowed.allowed, true)
    allowed.release()
  }
  assert.equal((await enterRequest(req, '/api/auth/login')).status, 429)
  const general = await enterRequest(req, '/api/products')
  assert.equal(general.allowed, true)
  general.release()
})

test('MFA disable HTTP route returns 429 after the authentication budget is exhausted', async () => {
  const ip = '127.0.99.97'
  for (let i = 0; i < env.rateLimitAuthMaxRequests; i++) {
    const response = await request('/api/auth/mfa/disable', {}, ip)
    assert.equal(response.status, 401)
  }
  const limited = await request('/api/auth/mfa/disable', {}, ip)
  assert.equal(limited.status, 429)
  assert.ok(limited.headers['Retry-After'])
})

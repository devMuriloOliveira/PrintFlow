import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

process.env.DATABASE_URL = ''
process.env.RESEND_API_KEY = 'fixture-key'
process.env.EMAIL_FROM = 'fixture@example.test'
process.env.APP_PUBLIC_URL = 'http://localhost:3000'
const { registerUser } = await import('../src/repositories/authRepository.js')
const { handleRequest } = await import('../src/routes/index.js')

const requestReset = email => new Promise(resolve => {
  const req = Object.assign(Readable.from([JSON.stringify({ email })]), { method: 'POST', url: '/api/auth/password-reset/request', headers: { host: 'localhost' }, socket: { remoteAddress: '127.0.0.42' } })
  const res = new EventEmitter()
  res.writeHead = function (status, headers) { this.status = status; this.headers = headers }
  res.end = function (body) { resolve({ status: this.status, body: JSON.parse(String(body)) }); this.emit('finish') }
  void handleRequest(req, res)
})

test('provider failure does not reveal whether an email exists', async () => {
  const email = 'reset-privacy@example.test'
  await registerUser({ name: 'Fixture', company: 'Fixture', email, password: 'SenhaForte1!' })
  const previousFetch = globalThis.fetch
  const previousWarn = console.warn
  const warnings = []
  globalThis.fetch = async () => { throw new Error('sensitive provider detail') }
  console.warn = (...args) => warnings.push(JSON.stringify(args))
  try {
    const existing = await requestReset(email)
    const missing = await requestReset('not-registered@example.test')
    assert.equal(existing.status, 202)
    assert.deepEqual(existing, missing)
    assert.equal(warnings.length, 1)
    assert.doesNotMatch(warnings[0], /reset-privacy|sensitive provider detail|fixture-key/)
  } finally { globalThis.fetch = previousFetch; console.warn = previousWarn }
})

import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL = ''
process.env.GOOGLE_CLIENT_ID = 'local-fixture-client'
const { verifyGoogleCredential } = await import('../src/services/googleAuth.js')

test('Google verification attaches a bounded abort signal to the external request', async () => {
  const previousFetch = globalThis.fetch
  const previousTimeout = AbortSignal.timeout
  let signal
  let timeoutMs
  AbortSignal.timeout = ms => { timeoutMs = ms; return new AbortController().signal }
  globalThis.fetch = async (_url, options) => {
    signal = options?.signal
    return { ok: true, json: async () => ({ aud: 'local-fixture-client', iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 60, email_verified: 'true', email: 'fixture@example.test', sub: 'fixture' }) }
  }
  try {
    const profile = await verifyGoogleCredential('fixture')
    assert.equal(profile.subject, 'fixture')
    assert.ok(signal instanceof AbortSignal)
    assert.equal(timeoutMs, 5000)
  } finally { globalThis.fetch = previousFetch; AbortSignal.timeout = previousTimeout }
})

test('an interrupted Google response body fails closed', async () => {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => { throw new DOMException('aborted', 'AbortError') } })
  try { await assert.rejects(verifyGoogleCredential('fixture'), /Nao foi possivel validar a conta Google/) }
  finally { globalThis.fetch = previousFetch }
})

test('a stalled Google request is aborted and fails closed', async () => {
  const previousFetch = globalThis.fetch
  const previousTimeout = AbortSignal.timeout
  const keepAlive = setTimeout(() => {}, 1000)
  AbortSignal.timeout = () => previousTimeout(20)
  globalThis.fetch = async (_url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  try { await assert.rejects(verifyGoogleCredential('fixture'), /Nao foi possivel validar a conta Google/) }
  finally { clearTimeout(keepAlive); globalThis.fetch = previousFetch; AbortSignal.timeout = previousTimeout }
})

test('an aborted Google verification fails closed without issuing a profile', async () => {
  const previousFetch = globalThis.fetch
  const previousTimeout = AbortSignal.timeout
  AbortSignal.timeout = () => AbortSignal.abort()
  globalThis.fetch = async (_url, options) => {
    if (options?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    return { ok: true, json: async () => ({ aud: 'local-fixture-client', iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 60, email_verified: 'true', email: 'fixture@example.test', sub: 'fixture' }) }
  }
  try { await assert.rejects(verifyGoogleCredential('fixture'), /Nao foi possivel validar a conta Google/) }
  finally { globalThis.fetch = previousFetch; AbortSignal.timeout = previousTimeout }
})

test('Google claims must match client, issuer, expiration and verified email', async () => {
  const previousFetch = globalThis.fetch
  const valid = { aud: 'local-fixture-client', iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 60, email_verified: 'true', email: 'fixture@example.test', sub: 'fixture' }
  try {
    for (const invalid of [{ aud: 'other-client' }, { iss: 'https://invalid.example.test' }, { exp: 1 }, { exp: 'invalid' }, { email_verified: 'false' }]) {
      globalThis.fetch = async () => ({ ok: true, json: async () => ({ ...valid, ...invalid }) })
      await assert.rejects(verifyGoogleCredential('fixture'))
    }
  } finally { globalThis.fetch = previousFetch }
})

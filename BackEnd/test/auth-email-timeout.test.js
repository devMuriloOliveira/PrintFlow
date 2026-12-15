import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL = ''
process.env.RESEND_API_KEY = 'fixture-key'
process.env.EMAIL_FROM = 'fixture@example.test'
process.env.APP_PUBLIC_URL = 'http://localhost:3000'
const { sendAuthEmail } = await import('../src/services/email.js')
const message = { email: 'recipient@example.test', subject: 'Fixture', text: 'Fixture' }

test('authentication email uses a bounded request', async () => {
  const previousFetch = globalThis.fetch
  const previousTimeout = AbortSignal.timeout
  let timeoutMs
  let signal
  AbortSignal.timeout = ms => { timeoutMs = ms; return new AbortController().signal }
  globalThis.fetch = async (_url, options) => { signal = options.signal; return { ok: true } }
  try {
    await sendAuthEmail(message)
    assert.equal(timeoutMs, 5000)
    assert.ok(signal instanceof AbortSignal)
  } finally { globalThis.fetch = previousFetch; AbortSignal.timeout = previousTimeout }
})

test('stalled authentication email fails with a safe error after abort', async () => {
  const previousFetch = globalThis.fetch
  const previousTimeout = AbortSignal.timeout
  const keepAlive = setTimeout(() => {}, 1000)
  AbortSignal.timeout = () => previousTimeout(20)
  globalThis.fetch = async (_url, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true })
  })
  try { await assert.rejects(sendAuthEmail(message), /Nao foi possivel enviar o e-mail de autenticacao/) }
  finally { clearTimeout(keepAlive); globalThis.fetch = previousFetch; AbortSignal.timeout = previousTimeout }
})

test('provider rejection and transport errors do not expose provider details', async () => {
  const previousFetch = globalThis.fetch
  try {
    for (const fetch of [async () => ({ ok: false }), async () => { throw new Error('fixture-private-detail') }]) {
      globalThis.fetch = fetch
      await assert.rejects(sendAuthEmail(message), error => error.message === 'Nao foi possivel enviar o e-mail de autenticacao.')
    }
  } finally { globalThis.fetch = previousFetch }
})

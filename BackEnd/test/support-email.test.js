import test from 'node:test'
import assert from 'node:assert/strict'
import { env } from '../src/config/env.js'
import { sendSupportRequestEmails } from '../src/services/email.js'

test('envia confirmação e aviso sem incluir a mensagem do cliente no aviso', async () => {
  const previous = { key: env.resendApiKey, from: env.emailFrom, inbox: env.supportInboxEmail, fetch: globalThis.fetch }
  const sent = []
  try {
    env.resendApiKey = 'test-key'
    env.emailFrom = 'Filamind <no-reply@example.com>'
    env.supportInboxEmail = 'suporte@example.com'
    globalThis.fetch = async (_url, options) => {
      sent.push(JSON.parse(options.body))
      return { ok: true, status: 200 }
    }
    const results = await sendSupportRequestEmails({ requesterEmail: 'cliente@example.com', protocolNumber: '1234567890123456', subject: 'Acesso à conta', requestKind: 'support' })
    assert.equal(results.length, 2)
    assert.ok(results.every(result => result.status === 'fulfilled'))
    assert.deepEqual(sent.map(message => message.to[0]), ['cliente@example.com', 'suporte@example.com'])
    assert.match(sent[0].text, /1234567890123456/)
    assert.match(sent[1].text, /fila Suporte/)
    assert.doesNotMatch(sent[1].text, /Acesso à conta/)
  } finally {
    env.resendApiKey = previous.key
    env.emailFrom = previous.from
    env.supportInboxEmail = previous.inbox
    globalThis.fetch = previous.fetch
  }
})

test('falha de entrega é retornada sem rejeitar o conjunto', async () => {
  const previous = { key: env.resendApiKey, from: env.emailFrom, inbox: env.supportInboxEmail, fetch: globalThis.fetch }
  try {
    env.resendApiKey = 'test-key'
    env.emailFrom = 'no-reply@example.com'
    env.supportInboxEmail = 'suporte@example.com'
    globalThis.fetch = async (_url, options) => ({ ok: JSON.parse(options.body).to[0] === 'cliente@example.com', status: 503 })
    const results = await sendSupportRequestEmails({ requesterEmail: 'cliente@example.com', protocolNumber: '1234567890123456', subject: 'Falha na fila', requestKind: 'support' })
    assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected'])
  } finally {
    env.resendApiKey = previous.key
    env.emailFrom = previous.from
    env.supportInboxEmail = previous.inbox
    globalThis.fetch = previous.fetch
  }
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleOperationalNotificationsList, handleOperationalNotificationRead } from '../src/routes/operations.js'

test('lista notificações paginadas mantendo o tenant e o destinatário', async () => {
  let query
  let response
  await handleOperationalNotificationsList({}, {}, new URL('http://localhost/?limit=26&offset=25'), {
    getUser: async () => ({ tenantId: 'tenant-a', id: 'user-a' }),
    runQuery: async (...args) => { query = args; return { rows: [{ id: 42, title: 'Antiga' }] } },
    send: (_res, status, body) => { response = { status, body } }
  })
  assert.deepEqual(query[2], ['tenant-a', 26, 'user-a', 25])
  assert.match(query[1], /recipient_id is null or recipient_id = \$3/)
  assert.match(query[1], /order by created_at desc, id desc\s+limit \$2 offset \$4/i)
  assert.equal(response.status, 200)
  assert.equal(response.body[0].id, '42')
})

test('marcação de leitura limita a atualização ao destinatário ou à empresa', async () => {
  let query
  let audit
  let response
  await handleOperationalNotificationRead({}, {}, '42', {
    getUser: async () => ({ tenantId: 'tenant-a', id: 'user-a' }),
    readBody: async () => ({}),
    runQuery: async (...args) => { query = args; return { rowCount: 1 } },
    audit: async (...args) => { audit = args },
    send: (_res, status, body) => { response = { status, body } }
  })
  assert.deepEqual(query[2], ['tenant-a', '42', 'user-a'])
  assert.match(query[1], /tenant_id = \$1 and id = \$2 and \(recipient_id is null or recipient_id = \$3\)/i)
  assert.equal(response.status, 200)
  assert.equal(audit[1].actorId, 'user-a')
})

test('notificação fora do escopo não é marcada nem auditada', async () => {
  let audited = false
  let status
  await handleOperationalNotificationRead({}, {}, '43', {
    getUser: async () => ({ tenantId: 'tenant-a', id: 'user-a' }),
    readBody: async () => ({}),
    runQuery: async () => ({ rowCount: 0 }),
    audit: async () => { audited = true },
    send: (_res, code) => { status = code }
  })
  assert.equal(status, 404)
  assert.equal(audited, false)
})

test('normaliza limites inválidos para valores seguros', async () => {
  let params
  await handleOperationalNotificationsList({}, {}, new URL('http://localhost/?limit=abc&offset=-3'), {
    getUser: async () => ({ tenantId: 't', id: 'u' }),
    runQuery: async (_tenant, _sql, values) => { params = values; return { rows: [] } },
    send: () => {}
  })
  assert.deepEqual(params, ['t', 25, 'u', 0])
})

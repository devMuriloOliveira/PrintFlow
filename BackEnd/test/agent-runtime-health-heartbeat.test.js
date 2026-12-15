import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { handleAgentHeartbeat, handleAgentCredentialRotateConfirm } = await import('../src/routes/agents.js')

const request = async (body, headers = { 'x-agent-id': '7', 'x-agent-secret': 'fixture-secret' }) => {
  const req = Readable.from([JSON.stringify(body)])
  req.headers = headers
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(body) }
  }
  await handleAgentHeartbeat(req, res)
  return res
}

// The handler and serialization run here; the SQL assertions cover the fallback
// persistence contract, not PostgreSQL execution, locking or RLS.
const captureHeartbeat = () => {
  const writes = []
  pool.query = async (sql, params) => {
    writes.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
    return { rowCount: 1, rows: [{ id: '7', tenant_id: 'tenant-a', last_seen_at: 'now' }] }
  }
  return writes
}

test('heartbeat persiste apenas a capacidade explicitamente anunciada e remove-a apos downgrade', async () => {
  const writes = captureHeartbeat()
  const body = { version: '0.1.38', runtimeHealth: {
    status: 'healthy', capabilities: { reconcilePrintStart: 1, unexpected: true }, recordedAtMs: 9_999_999_999_999
  } }
  assert.equal((await request(body)).status, 200)
  assert.deepEqual(JSON.parse(writes[0].params[5]).capabilities, { reconcilePrintStart: 1 })
  assert.equal(JSON.parse(writes[0].params[5]).recordedAtMs, undefined, 'Agent clock is never persisted')
  assert.match(writes[0].sql, /jsonb_build_object\('recordedAtMs', floor\(extract\(epoch from clock_timestamp\(\)\) \* 1000\)::bigint\)/)

  for (const runtimeHealth of [{ status: 'healthy' }, { capabilities: { reconcilePrintStart: true } },
    { capabilities: { reconcilePrintStart: '1' } }, { capabilities: { reconcilePrintStart: 2 } }]) {
    assert.equal((await request({ version: '0.1.37', runtimeHealth })).status, 200)
    assert.equal(JSON.parse(writes.at(-1).params[5]).capabilities, undefined)
  }
  assert.ok(writes.every(write => write.params[0] === '7'))
})

test('heartbeat antigo ou health malformado invalida capacidade antiga preservando outra telemetria', async () => {
  const writes = captureHeartbeat()
  for (const runtimeHealth of [undefined, null, [], 'invalid', 1, true]) {
    assert.equal((await request({ version: '0.1.37', runtimeHealth })).status, 200)
    const write = writes.at(-1)
    assert.equal(write.params[5], null)
    assert.match(write.sql, /runtime_health = coalesce\(\$6::jsonb \|\| jsonb_build_object\('recordedAtMs', floor\(extract\(epoch from clock_timestamp\(\)\) \* 1000\)::bigint\), runtime_health #- '\{capabilities,reconcilePrintStart\}'\)/)
    assert.match(write.sql, /where id = \$1 and \( secret_hash = \$2 or \( pending_secret_hash = \$2 and pending_secret_expires_at > now\(\) \) \) and secret_hash is not null and status <> 'revoked'/)
    assert.notEqual(write.params[1], 'fixture-secret')
  }
})

test('heartbeat sem credenciais ou com versao nao suportada nao grava capacidades', async () => {
  const writes = captureHeartbeat()
  const runtimeHealth = { capabilities: { reconcilePrintStart: 1 } }
  assert.equal((await request({ version: '0.1.38', runtimeHealth }, {})).status, 401)
  assert.equal((await request({ version: '0.1.9', runtimeHealth })).status, 426)
  assert.equal(writes.length, 0)
})

test('confirmacao de rotacao invalida capacidade anterior no mesmo update das credenciais', async () => {
  const writes = []
  pool.query = async (sql, params) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q.includes('from agents')) return { rowCount: 1, rows: [{ id: '7', tenant_id: 'tenant-a', agent_version: '0.1.38' }] }
    writes.push({ sql: q, params })
    return { rowCount: 1, rows: [{ credential_version: 2 }] }
  }
  const req = Readable.from([])
  req.headers = { 'x-agent-id': '7', 'x-agent-secret': 'fixture-secret' }
  const res = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
  await handleAgentCredentialRotateConfirm(req, res)
  assert.equal(res.status, 200)
  assert.equal(res.body.credentialVersion, 2)
  assert.equal(writes.length, 1)
  assert.match(writes[0].sql, /secret_rotated_at = now\(\), runtime_health = runtime_health #- '\{capabilities,reconcilePrintStart\}'/)
  assert.match(writes[0].sql, /where id = \$1 and tenant_id = \$2 and pending_secret_hash = \$3/)
  assert.deepEqual(writes[0].params.slice(0, 2), ['7', 'tenant-a'])
})

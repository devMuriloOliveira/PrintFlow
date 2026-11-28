import assert from 'node:assert/strict'
import test from 'node:test'

process.env.DATABASE_URL = ''
process.env.PLATFORM_SUPER_ADMIN_EMAILS = 'developer@example.com'
process.env.DATA_ENCRYPTION_KEY = 'agent-pairing-test-key-not-for-production'

const { claimAgentPairingCode } = await import('../src/services/agentPairingCode.js')
const { blindIndex } = await import('../src/security/crypto.js')

test('codigo de pareamento e reivindicado uma unica vez de forma atomica', async () => {
  let available = true
  const calls = []
  const executeQuery = async (sql, params) => {
    calls.push({ sql, params })
    if (!available) return { rows: [] }
    available = false
    return { rows: [{ id: params[0] }] }
  }

  const scopes = []
  const runWithTenant = async (tenantId, callback) => {
    scopes.push(tenantId)
    return callback({ query: executeQuery })
  }
  const pairing = { id: 42, tenant_id: 'tenant-a' }
  assert.equal(await claimAgentPairingCode(pairing, true, runWithTenant), true)
  assert.equal(await claimAgentPairingCode(pairing, true, runWithTenant), false)
  assert.deepEqual(scopes, ['tenant-a', 'tenant-a'])
  assert.match(calls[0].sql, /used_at is null/)
  assert.match(calls[0].sql, /expires_at > now\(\)/)
  assert.match(calls[0].sql, /returning id/)
  assert.deepEqual(calls[0].params, [42, 'tenant-a', true, [blindIndex('developer@example.com')]])
})

test('claim revalida emissor autorizado no UPDATE e vincula codigo ao tenant', async () => {
  const calls = []
  const runWithTenant = async (tenantId, callback) => {
    assert.equal(tenantId, 'tenant-a')
    return callback({ query: async (sql, params) => {
      calls.push({ sql, params })
      return { rows: [] }
    } })
  }
  assert.equal(await claimAgentPairingCode({ id: 42, tenant_id: 'tenant-a' }, false, runWithTenant), false)
  const [{ sql, params }] = calls
  assert.deepEqual(params, [42, 'tenant-a', false, [blindIndex('developer@example.com')]])
  assert.match(sql, /where id = \$1\s+and tenant_id = \$2/)
  assert.match(sql, /and \(\$3::boolean or exists/)
  assert.match(sql, /developer.id::text = agent_pairing_codes.issuer_user_id/)
  assert.match(sql, /developer.tenant_id = agent_pairing_codes.tenant_id/)
  assert.match(sql, /membership.tenant_id = agent_pairing_codes.tenant_id/)
  assert.match(sql, /membership.status = 'active'/)
  assert.match(sql, /membership.role in \('owner', 'admin', 'producao'\)/)
  assert.match(sql, /administrator.status = 'active'/)
  assert.match(sql, /developer.status = 'active'/)
  assert.match(sql, /developer.role = 'platform_super_admin'/)
  assert.match(sql, /developer.email_hash = any\(\$4::text\[\]\)/)
})

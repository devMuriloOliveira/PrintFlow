import assert from 'node:assert/strict'
import test from 'node:test'

process.env.DATABASE_URL = ''
process.env.PLATFORM_SUPER_ADMIN_EMAILS = 'developer@example.com'
process.env.DATA_ENCRYPTION_KEY = 'agent-developer-test-key-not-for-production'

const { findAgentDeveloper, selectPendingAgentCommand, claimPendingAgentCommand } = await import('../src/services/agentDeveloperAccess.js')
const { blindIndex, encryptField } = await import('../src/security/crypto.js')
const { canAccessRequest } = await import('../src/auth/authorization.js')

test('pareamento usa autor persistido, tenant e cadastro administrativo ativo', async () => {
  const calls = []
  const execute = async (sql, params) => {
    calls.push({ sql, params })
    return { rows: [{ id: 'dev-a', email: encryptField('developer@example.com') }] }
  }
  assert.equal(await findAgentDeveloper(execute, 'tenant-a', null), null)
  assert.equal(calls.length, 0)
  assert.deepEqual(await findAgentDeveloper(execute, 'tenant-a', 'dev-a'), {
    id: 'dev-a', tenantId: 'tenant-a', email: 'developer@example.com', platformRole: 'platform_super_admin'
  })
  assert.deepEqual(calls[0].params, ['dev-a', 'tenant-a', [blindIndex('developer@example.com')]])
  assert.match(calls[0].sql, /administrator.status = 'active'/)
  assert.match(calls[0].sql, /developer.status = 'active'/)
  assert.match(calls[0].sql, /membership.status = 'active'/)
  assert.match(calls[0].sql, /developer.role = 'platform_super_admin'/)
  assert.match(calls[0].sql, /developer.tenant_id = account.tenant_id/)
  const rejected = await findAgentDeveloper(async () => ({ rows: [] }), 'tenant-a', 'revoked-dev')
  assert.equal(rejected, null)
})

test('selecao e claim limitam isencao ao autor do comando e revalidam o estado atual', async () => {
  const calls = []
  const agent = { id: 'agent-a', tenant_id: 'tenant-a' }
  const execute = async (sql, params) => { calls.push({ sql, params }); return { rows: [], rowCount: 0 } }
  const scopes = []
  const runWithTenant = async (tenantId, callback) => { scopes.push(tenantId); return callback({ query: execute }) }
  await selectPendingAgentCommand(agent, false, runWithTenant)
  await claimPendingAgentCommand(agent, 'command-4', { printer: 'printer-a' }, false, runWithTenant)
  assert.deepEqual(scopes, ['tenant-a', 'tenant-a'])
  for (const { sql } of calls) {
    assert.match(sql, /developer.id::text = agent_commands.requested_by_user_id/)
    assert.match(sql, /membership.tenant_id = agent_commands.tenant_id/)
    assert.match(sql, /administrator.status = 'active'/)
    assert.match(sql, /membership.status = 'active'/)
    assert.match(sql, /developer.email_hash = any/)
    assert.match(sql, /status = 'pending'/)
  }
  assert.deepEqual(calls[0].params, ['agent-a', 'tenant-a', false, [blindIndex('developer@example.com')]])
  assert.deepEqual(calls[1].params, ['command-4', '{"printer":"printer-a"}', 'agent-a', 'tenant-a', false, [blindIndex('developer@example.com')]])
  assert.match(calls[0].sql, /and \(\$3::boolean or exists/)
  assert.match(calls[0].sql, /order by created_at asc, id asc limit 1/)
  assert.match(calls[1].sql, /where id = \$1 and agent_id = \$3 and tenant_id = \$4/)
  assert.match(calls[1].sql, /and \(\$5::boolean or exists/)
})

test('empresa com plano permite comandos legados; allowlist removida nao vira isencao', async () => {
  const { env } = await import('../src/config/env.js')
  const previous = env.platformSuperAdminEmails
  try {
    env.platformSuperAdminEmails = []
    const calls = []
    const execute = async (sql, params) => { calls.push({ sql, params }); return { rows: [], rowCount: 0 } }
    const agent = { id: 'agent-a', tenant_id: 'tenant-a' }
    const runWithTenant = async (tenantId, callback) => {
      assert.equal(tenantId, 'tenant-a')
      return callback({ query: execute })
    }
    await selectPendingAgentCommand(agent, true, runWithTenant)
    await claimPendingAgentCommand(agent, 'legacy-command', {}, true, runWithTenant)
    assert.deepEqual(calls[0].params, ['agent-a', 'tenant-a', true, []])
    assert.deepEqual(calls[1].params, ['legacy-command', '{}', 'agent-a', 'tenant-a', true, []])
  } finally { env.platformSuperAdminEmails = previous }
})

test('roles admitidas pela isencao mantem a autorizacao atual de producao', () => {
  for (const role of ['owner', 'admin', 'producao']) assert.equal(canAccessRequest({ role }, 'POST', '/api/agents/1/printer-start'), true)
  for (const role of ['usuario', 'financeiro']) assert.equal(canAccessRequest({ role }, 'POST', '/api/agents/1/printer-start'), false)
})

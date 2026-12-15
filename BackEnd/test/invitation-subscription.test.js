import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'test-auth-secret-not-used-outside-tests'
process.env.DATA_ENCRYPTION_KEY = 'test-data-key-not-used-outside-tests'
process.env.WEBHOOK_SHARED_SECRET = 'test-webhook-secret-not-used-outside-tests'
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { acceptInvitation } = await import('../src/repositories/invitationsRepository.js')
const { encryptField } = await import('../src/security/crypto.js')

test('convite pendente nao cria usuario depois do downgrade para FREE', async () => {
  const calls = []
  pool.query = async () => ({ rows: [{ id: 'invite-1', tenant_id: 'tenant-a' }], rowCount: 1 })
  pool.connect = async () => ({
    async query(sql) {
      calls.push(sql)
      if (sql.includes('select id, tenant_id, email, email_hash, role from tenant_invitations')) {
        return { rows: [{ id: 'invite-1', tenant_id: 'tenant-a', email: 'email', email_hash: 'hash', role: 'usuario' }], rowCount: 1 }
      }
      if (sql.includes('select id from users')) return { rows: [], rowCount: 0 }
      if (sql.includes('from tenants tenant')) return { rows: [{ status: 'active', plan_code: 'free', limits: {}, features: { team: false } }] }
      if (sql.includes('insert into users')) throw new Error('USUARIO_CRIADO_INDEVIDAMENTE')
      return { rows: [], rowCount: 0 }
    },
    release() {}
  })

  await assert.rejects(acceptInvitation({ token: 'test-token', name: 'Pessoa', password: 'Teste123!Senha' }), /plano|equipe|PRO/i)
  assert.equal(calls.some(sql => sql.includes('insert into users')), false)
  assert.equal(calls.some(sql => sql.trim().toLowerCase() === 'rollback'), true)
})

test('PRO permite aceitar convite com sete usuarios ativos e rejeita no limite de oito', async () => {
  let count = 7
  let inserts = 0
  pool.query = async () => ({ rows: [{ id: 'invite-1', tenant_id: 'tenant-a' }], rowCount: 1 })
  pool.connect = async () => ({
    async query(sql) {
      if (sql.includes('select id, tenant_id, email, email_hash, role from tenant_invitations')) return { rows: [{ id: 'invite-1', tenant_id: 'tenant-a', email: encryptField('pessoa@example.test'), email_hash: 'hash', role: 'usuario' }], rowCount: 1 }
      if (sql.includes('select id from users')) return { rows: [], rowCount: 0 }
      if (sql.includes('from tenants tenant')) return { rows: [{ status: 'active', plan_code: 'starter', limits: { users: 8 }, features: { team: true } }] }
      if (sql.includes('count(*)')) return { rows: [{ count }] }
      if (sql.includes('insert into users')) {
        inserts++
        return { rows: [{ id: 1, tenant_id: 'tenant-a', name: encryptField('Pessoa'), email: encryptField('pessoa@example.test'), status: 'active', token_version: 0 }], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {}
  })

  const user = await acceptInvitation({ token: 'test-token', name: 'Pessoa', password: 'Teste123!Senha' })
  assert.equal(user.tenantId, 'tenant-a')
  assert.equal(user.role, 'usuario')
  count = 8
  await assert.rejects(acceptInvitation({ token: 'test-token', name: 'Pessoa', password: 'Teste123!Senha' }), /maximo 8 users/)
  assert.equal(inserts, 1)
})

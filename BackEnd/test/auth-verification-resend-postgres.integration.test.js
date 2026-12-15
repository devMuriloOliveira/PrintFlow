import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import pg from 'pg'

test('verification cooldown is serialized and preserves prior links in isolated PostgreSQL', { skip: process.env.FILA_MFA_ATOMIC_TEST_PORT !== '55449' }, async () => {
  const probe = new pg.Client({ host: '127.0.0.1', port: 55449, user: 'auth_test', database: 'postgres' })
  await probe.connect()
  try {
    const { rows } = await probe.query("select current_setting('data_directory') as directory")
    assert.equal(resolve(rows[0].directory).toLowerCase(), resolve('.tmp-mfa-atomic-pg17-20261210').toLowerCase())
  } finally { await probe.end() }
  process.env.DATABASE_URL = 'postgres://auth_test@127.0.0.1:55449/postgres'
  process.env.DB_SSL = 'false'
  process.env.AUTH_SECRET = 'local-mfa-atomic-auth-secret-32-characters'
  process.env.DATA_ENCRYPTION_KEY = 'local-mfa-atomic-data-secret-32-characters'
  process.env.WEBHOOK_SHARED_SECRET = 'local-mfa-atomic-webhook-secret-32-characters'
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
  process.env.AUTH_REQUIRE_EMAIL_VERIFICATION = 'true'
  const { migrate } = await import('../src/db/migrate.js')
  const { pool } = await import('../src/db/pool.js')
  const { registerUser, createEmailVerificationToken, consumeAuthEmailToken, markEmailVerified } = await import('../src/repositories/authRepository.js')
  try {
    await migrate()
    const user = await registerUser({ name: 'Fixture', company: 'Fixture', email: `verification-race-${Date.now()}@example.test`, password: 'SenhaForte1!' })
    const attempts = await Promise.all(Array.from({ length: 8 }, () => createEmailVerificationToken(user.id)))
    const issued = attempts.filter(Boolean)
    assert.equal(issued.length, 1)
    let rows = await pool.query("select count(*)::int as count from auth_email_tokens where user_id=$1 and purpose='verify_email'", [String(user.id)])
    assert.equal(rows.rows[0].count, 1)
    // Age only the fixture's cooldown marker, without expiring the link.
    await pool.query("update auth_email_tokens set created_at=now()-interval '61 seconds' where user_id=$1 and purpose='verify_email'", [String(user.id)])
    const second = await createEmailVerificationToken(user.id)
    assert.ok(second)
    assert.equal(await consumeAuthEmailToken(issued[0].token, 'verify_email'), user.id)
    assert.equal(await consumeAuthEmailToken(second.token, 'verify_email'), user.id)
    assert.equal(await createEmailVerificationToken(user.id), null, 'consumed token must still count toward cooldown')
    await markEmailVerified(user.id)
    await pool.query("update auth_email_tokens set created_at=now()-interval '61 seconds' where user_id=$1 and purpose='verify_email'", [String(user.id)])
    assert.equal(await createEmailVerificationToken(user.id), null, 'verified account must not receive a new token')
  } finally { await pool.end() }
})

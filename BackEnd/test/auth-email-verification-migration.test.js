import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

// Uses only a temporary table on an explicitly selected, disposable local server.
const port = process.env.FILA_AUTH_MIGRATION_TEST_PORT
test('migration preserves pending email verification across restarts', { skip: !port }, async () => {
  assert.equal(port, '55448')
  const client = new pg.Client({ host: '127.0.0.1', port: Number(port), user: 'auth_test', database: 'postgres' })
  await client.connect()
  try {
    const { rows: [server] } = await client.query('select current_setting($1) as data_directory', ['data_directory'])
    assert.match(server.data_directory.replaceAll('\\', '/'), /\.tmp-login-auth-pg16-20261210$/)
    await client.query('create temporary table users (id integer primary key, created_at timestamptz not null default now())')
    await client.query('insert into users (id) values (1)')
    const source = await readFile(new URL('../src/db/migrate.js', import.meta.url), 'utf8')
    const statements = [...source.matchAll(/await query\(`([^`]*email_verified_at[^`]*)`\)/g)].map(match => match[1])
    assert.ok(statements.length > 0)
    for (const sql of statements) await client.query(sql)
    const legacy = await client.query('select email_verified_at from users where id = 1')
    assert.ok(legacy.rows[0].email_verified_at)
    await client.query('insert into users (id) values (2)')
    for (const sql of statements) await client.query(sql)
    const pending = await client.query('select email_verified_at from users where id = 2')
    assert.equal(pending.rows[0].email_verified_at, null)
  } finally {
    await client.end()
  }
})

test('full migration preserves a newly registered pending account on restart', { skip: !port }, async () => {
  assert.equal(port, '55448')
  const probe = new pg.Client({ host: '127.0.0.1', port: Number(port), user: 'auth_test', database: 'postgres' })
  await probe.connect()
  try {
    const { rows: [server] } = await probe.query('select current_setting($1) as data_directory', ['data_directory'])
    assert.match(server.data_directory.replaceAll('\\', '/'), /\.tmp-login-auth-pg16-20261210$/)
  } finally { await probe.end() }
  process.env.DATABASE_URL = 'postgres://auth_test@127.0.0.1:55448/postgres'
  process.env.DB_SSL = 'false'
  process.env.AUTH_SECRET = 'local-auth-migration-secret-32-characters'
  process.env.DATA_ENCRYPTION_KEY = 'local-auth-migration-data-key-32-characters'
  process.env.WEBHOOK_SHARED_SECRET = 'local-auth-migration-webhook-secret-32-characters'
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
  process.env.AUTH_REQUIRE_EMAIL_VERIFICATION = 'true'
  const { migrate } = await import('../src/db/migrate.js')
  const { pool } = await import('../src/db/pool.js')
  const { registerUser, loginUser, enableUserMfa } = await import('../src/repositories/authRepository.js')
  const { createTotpCode } = await import('../src/services/mfa.js')
  try {
    await migrate()
    const email = `pending-migration-${Date.now()}@example.test`
    const user = await registerUser({ name: 'Fixture', company: 'Empresa fixture', email, password: 'SenhaForte1!' })
    await migrate()
    const result = await pool.query('select email_verified_at from users where id::text = $1', [String(user.id)])
    assert.equal(result.rows[0].email_verified_at, null)
    await assert.rejects(loginUser({ email, password: 'SenhaForte1!' }), /Confirme seu e-mail/)
    const secret = 'JBSWY3DPEHPK3PXP'
    await enableUserMfa(user.id, secret, createTotpCode(secret))
    await assert.rejects(enableUserMfa(user.id, secret, createTotpCode(secret)), /MFA.*ativado/)
  } finally { await pool.end() }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import pg from 'pg'

const challengeFixture = process.env.FILA_MFA_CHALLENGE_TEST_PORT === '55474'
const concurrencyFixture = process.env.FILA_AUTH_CONCURRENCY_TEST_PORT === '55487'
const port = concurrencyFixture ? 55487 : challengeFixture ? 55474 : 55461
const enabled = concurrencyFixture || challengeFixture || process.env.FILA_MFA_RECOVERY_TEST_PORT === '55461'
test('MFA recovery is atomic and serialized in disposable PostgreSQL', { skip: !enabled }, async t => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'Run only through node --test so .env.local is never loaded')
  const expectedDirectory = resolve(concurrencyFixture ? '.tmp-auth-session-concurrency-pg17-20261214' : challengeFixture ? '.tmp-mfa-challenge-pg17-20261214' : '.tmp-mfa-recovery-pg17-20261211').toLowerCase()
  const admin = new pg.Client({ host: '127.0.0.1', port, user: 'recovery_bootstrap', database: 'postgres' })
  await admin.connect()
  try {
    const { rows: [identity] } = await admin.query("select current_setting('data_directory') as directory, host(inet_server_addr()) as host, inet_server_port() as port")
    assert.equal(resolve(identity.directory).toLowerCase(), expectedDirectory)
    assert.deepEqual({ host: identity.host, port: identity.port }, { host: '127.0.0.1', port })
  } finally { await admin.end() }
  const schema = `mfa_fixture_${process.pid}_${Date.now()}`
  const fixture = new pg.Client({ host: '127.0.0.1', port, user: 'recovery_fixture', database: 'recovery_fixture', options: `-c search_path=${schema}` })
  await fixture.connect()
  const { rows: [role] } = await fixture.query('select current_user as name, current_database() as database, rolsuper, rolbypassrls from pg_roles where rolname=current_user')
  assert.deepEqual(role, { name: 'recovery_fixture', database: 'recovery_fixture', rolsuper: false, rolbypassrls: false })
  // Fixture tables only; never import or execute application migrations.
  await fixture.query(`create schema ${schema};
    create table tenants(id text primary key, document text default '');
    create table users(id bigserial primary key, tenant_id text references tenants(id) on delete cascade, name text, email text, role text, status text default 'active', token_version int default 0, password_hash text default '', updated_at timestamptz default now());
    create table tenant_memberships(tenant_id text references tenants(id) on delete cascade, user_id bigint references users(id) on delete cascade, role text, status text default 'active');
    create table user_mfa(user_id text primary key, secret text, enabled boolean, updated_at timestamptz default now());
    create table auth_email_tokens(token_hash text primary key, user_id text, purpose text, expires_at timestamptz, consumed_at timestamptz, created_at timestamptz default now());
    create table refresh_tokens(id bigserial primary key, tenant_id text references tenants(id) on delete cascade, user_id text, session_id text, token_hash text unique, expires_at timestamptz, revoked_at timestamptz, replaced_by_hash text, ip_masked text, device_label text, user_agent text, last_seen_at timestamptz, created_at timestamptz default now());
    create table tenant_deletion_requests(id text primary key, tenant_id text unique references tenants(id) on delete cascade, requested_by text, status text default 'pending', scheduled_for timestamptz, cancelled_at timestamptz, cancellation_reason text, evidence jsonb default '{}');
    create table operational_audit_events(id bigserial primary key, tenant_id text references tenants(id) on delete cascade, action text, actor_type text, actor_id text, entity_type text, entity_id text, details jsonb, created_at timestamptz default now());
    create table platform_tenant_deletion_audit(id bigserial primary key, deletion_request_id text, event_type text, evidence jsonb, ip_hash text, user_agent text, created_at timestamptz default now());`)
  // Refresh lookup/rotation is global in the application; refresh_tokens is not
  // in migrate.js tenantTables. Keep that contract rather than hiding a live
  // token from rotateRefreshToken behind fixture-only RLS.
  for (const table of ['tenant_memberships', 'tenant_deletion_requests', 'operational_audit_events']) await fixture.query(`alter table ${table} enable row level security; alter table ${table} force row level security; create policy fixture_tenant on ${table} using (tenant_id=current_setting('app.tenant_id',true)) with check (tenant_id=current_setting('app.tenant_id',true))`)
  for (const table of ['products', 'orders', 'print_jobs', 'expenses', 'clients', 'agents']) await fixture.query(`create table ${table}(tenant_id text references tenants(id) on delete cascade${table === 'products' ? ", print_file_storage_key text default ''" : ''})`)
  process.env.DATABASE_URL = `postgres://recovery_fixture@127.0.0.1:${port}/recovery_fixture?options=${encodeURIComponent(`-c search_path=${schema}`)}`
  process.env.DB_SSL = 'false'
  process.env.AUTH_SECRET = 'local-recovery-fixture-auth-secret-32-characters'
  process.env.DATA_ENCRYPTION_KEY = 'local-recovery-fixture-data-secret-32-characters'
  process.env.WEBHOOK_SHARED_SECRET = 'local-recovery-fixture-webhook-secret-32-characters'
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
  const { pool, withTenant } = await import('../src/db/pool.js')
  const repository = await import('../src/repositories/authRepository.js')
  const { handleMfaLogin } = await import('../src/routes/auth.js')
  const { cancelTenantDeletionOnLogin, requestTenantDeletion } = await import('../src/services/tenantDeletion.js')
  const { hashPassword } = await import('../src/auth/password.js')
  const { createTotpCode } = await import('../src/services/mfa.js')
  const secret = 'JBSWY3DPEHPK3PXP'
  let next = 0
  const userFixture = async () => {
    const tenantId = `fixture-${++next}`
    await fixture.query('insert into tenants values ($1)', [tenantId])
    const { rows: [row] } = await fixture.query("insert into users(tenant_id,name,email,role) values ($1,'Fixture',$2,'admin') returning id", [tenantId, `${tenantId}@example.test`])
    const user = { id: String(row.id), tenantId, name: 'Fixture', email: `${tenantId}@example.test`, role: 'owner', status: 'active', tokenVersion: 0 }
    await withTenant(tenantId, client => client.query("insert into tenant_memberships(tenant_id,user_id,role) values ($1,$2,'owner')", [tenantId, user.id]))
    await repository.enableUserMfa(user.id, secret, createTotpCode(secret))
    return user
  }
  const response = () => ({ writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = JSON.parse(String(body)) } })
  const login = (challenge, recoveryCode, res = response(), code, resetMfa) => handleMfaLogin(Object.assign(Readable.from([JSON.stringify({ challengeToken: challenge.token, recoveryCode, code, resetMfa })]), { headers: {}, socket: { remoteAddress: '127.0.0.1' } }), res).then(() => res)
  const hash = value => createHash('sha256').update(value).digest('hex')
  const recoveryHash = (user, code) => hash(`mfa_recovery:${user.id}:${code.replaceAll('-', '').toLowerCase()}`)
  const activeCodes = user => fixture.query("select token_hash from auth_email_tokens where user_id=$1 and purpose='mfa_recovery' and consumed_at is null and expires_at>clock_timestamp()", [user.id])
  const waitBlocked = async pid => {
    for (let i = 0; i < 100; i++) {
      const { rows } = await fixture.query('select cardinality(pg_blocking_pids($1)) > 0 as blocked', [pid])
      if (rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail('expected database lock wait was not observed')
  }
  const waitQuery = async (prefix, count = 1) => {
    for (let i = 0; i < 100; i++) {
      const { rows } = await fixture.query("select pid from pg_stat_activity where datname='recovery_fixture' and pid<>pg_backend_pid() and query like $1 and wait_event_type='Lock'", [`${prefix}%`])
      if (rows.length >= count) return rows
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail(`expected blocked query: ${prefix}`)
  }
  const waitLockCount = async count => {
    for (let i = 0; i < 100; i++) {
      const { rows } = await fixture.query("select pid, query, pg_blocking_pids(pid) as blockers from pg_stat_activity where datname='recovery_fixture' and pid<>pg_backend_pid() and wait_event_type='Lock'")
      if (rows.length >= count) return rows
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail(`expected ${count} database lock waits`)
  }
  try {
    await t.test('only hashes persist; concurrent regeneration leaves exactly one lot and a failed rotation preserves it', async () => {
      const user = await userFixture()
      const lots = await Promise.all([repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret)), repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))])
      let { rows } = await activeCodes(user)
      assert.equal(rows.length, 10)
      assert.ok(rows.every(row => /^[a-f0-9]{64}$/.test(row.token_hash)))
      const winners = lots.filter(lot => lot.codes.every(code => rows.some(row => row.token_hash === recoveryHash(user, code))))
      assert.equal(winners.length, 1)
      const previous = rows.map(row => row.token_hash).sort()
      await fixture.query(`create function fail_rotation() returns trigger language plpgsql as $$ begin if new.action='mfa.recovery_codes.rotated' then raise exception 'fixture rotation failure'; end if; return new; end $$; create trigger fail_rotation before insert on operational_audit_events for each row execute function fail_rotation()`)
      try { await assert.rejects(repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret)), /fixture rotation failure/) }
      finally { await fixture.query('drop trigger fail_rotation on operational_audit_events') }
      assert.deepEqual((await activeCodes(user)).rows.map(row => row.token_hash).sort(), previous)
    })
    await t.test('recovery, challenge, refresh, deletion and audit roll back together after session creation', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      await withTenant(user.tenantId, client => client.query("insert into tenant_deletion_requests(id,tenant_id,requested_by,scheduled_for) values ($1,$1,$2,now()+interval '1 day')", [user.tenantId, user.id]))
      await fixture.query(`create function fail_used() returns trigger language plpgsql as $$ begin if new.action='mfa.recovery_code.used' then raise exception 'fixture audit failure'; end if; return new; end $$; create trigger fail_used before insert on operational_audit_events for each row execute function fail_used()`)
      const failed = response()
      try { await assert.rejects(login(challenge, codes[0], failed), /fixture audit failure/) }
      finally { await fixture.query('drop trigger fail_used on operational_audit_events') }
      assert.equal(failed.status, undefined)
      const state = await withTenant(user.tenantId, client => client.query("select (select count(*)::int from refresh_tokens where tenant_id=$1) sessions, (select status from tenant_deletion_requests) deletion, (select count(*)::int from operational_audit_events where action='tenant.deletion.cancelled') audits", [user.tenantId]))
      assert.deepEqual(state.rows[0], { sessions: 0, deletion: 'pending', audits: 0 })
      const tokens = await fixture.query('select consumed_at from auth_email_tokens where token_hash=any($1::text[])', [[hash(challenge.token), recoveryHash(user, codes[0])]])
      assert.deepEqual(tokens.rows, [{ consumed_at: null }, { consumed_at: null }])
      const success = await login(challenge, codes[0])
      assert.equal(success.status, 200)
      assert.equal(success.body.deletionCancelled, true)
      assert.ok(success.headers['Set-Cookie'])
      const replay = await repository.createMfaChallenge(user.id, user.tokenVersion)
      assert.equal((await login(replay, codes[0])).status, 400)
    })
    await t.test('concurrent use creates one session; disabling invalidates old codes and challenges across reactivation', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      const results = await Promise.allSettled([login(challenge, codes[0]), login(challenge, codes[0])])
      assert.equal(results.filter(result => result.status === 'fulfilled' && result.value.status === 200).length, 1)
      const count = await withTenant(user.tenantId, client => client.query('select count(*)::int as count from refresh_tokens where tenant_id=$1', [user.tenantId]))
      assert.equal(count.rows[0].count, 1)
      const oldChallenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      await repository.disableUserMfa(user.id, { recoveryCode: codes[1] })
      await repository.enableUserMfa(user.id, secret, createTotpCode(secret))
      await assert.rejects(login(oldChallenge, undefined, response(), createTotpCode(secret)), /Token invalido/)
      const fresh = await repository.createMfaChallenge(user.id, user.tokenVersion)
      assert.equal((await login(fresh, codes[2])).status, 400)
      assert.equal((await activeCodes(user)).rows.length, 0)
    })
    await t.test('code expiration and authenticator replacement while waiting are checked after the mutex', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      const barrier = await pool.connect()
      try {
        await barrier.query('begin')
        await barrier.query('select user_id from user_mfa where user_id=$1 for update', [user.id])
        const pending = login(challenge, codes[0]); pending.catch(() => {})
        const activity = await fixture.query("select pid from pg_stat_activity where datname='recovery_fixture' and pid<>pg_backend_pid() and query like 'select secret from user_mfa%' and wait_event_type='Lock'")
        let pid = activity.rows[0]?.pid
        for (let i = 0; !pid && i < 100; i++) {
          await new Promise(resolve => setTimeout(resolve, 25))
          pid = (await fixture.query("select pid from pg_stat_activity where datname='recovery_fixture' and query like 'select secret from user_mfa%' and wait_event_type='Lock'")).rows[0]?.pid
        }
        assert.ok(pid)
        await waitBlocked(pid)
        await barrier.query('update auth_email_tokens set expires_at=clock_timestamp()-interval \'1 second\' where token_hash=$1', [recoveryHash(user, codes[0])])
        await barrier.query('commit')
        assert.equal((await pending).status, 400)
        assert.equal((await fixture.query('select consumed_at from auth_email_tokens where token_hash=$1', [recoveryHash(user, codes[0])])).rows[0].consumed_at, null)
      } finally { await barrier.query('rollback').catch(() => {}); barrier.release() }
      const other = await repository.createMfaChallenge(user.id, user.tokenVersion)
      const lock = await pool.connect()
      try {
        await lock.query('begin')
        await lock.query('select user_id from user_mfa where user_id=$1 for update', [user.id])
        const pending = login(other, undefined, response(), createTotpCode(secret)); pending.catch(() => {})
        let totpWaiting = false
        for (let i = 0; i < 100 && !totpWaiting; i++) {
          totpWaiting = Boolean((await fixture.query("select 1 from pg_stat_activity where datname='recovery_fixture' and query like 'select secret from user_mfa%' and wait_event_type='Lock'")).rowCount)
          if (!totpWaiting) await new Promise(resolve => setTimeout(resolve, 25))
        }
        assert.equal(totpWaiting, true)
        await lock.query('delete from user_mfa where user_id=$1', [user.id])
        await lock.query('commit')
        assert.equal((await pending).status, 400)
      } finally { await lock.query('rollback').catch(() => {}); lock.release() }
      const sessions = await withTenant(user.tenantId, client => client.query('select count(*)::int as count from refresh_tokens where tenant_id=$1', [user.tenantId]))
      assert.equal(sessions.rows[0].count, 0)
    })
    await t.test('regeneration versus use serializes; revocation does not deadlock behind a recovery login', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      const barrier = await pool.connect()
      let pendingLogin
      let pendingRotation
      try {
        await barrier.query('begin')
        await barrier.query('select user_id from user_mfa where user_id=$1 for update', [user.id])
        pendingLogin = login(challenge, codes[0]); pendingLogin.catch(() => {})
        pendingRotation = repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret)); pendingRotation.catch(() => {})
        let blocked = 0
        for (let i = 0; i < 100 && blocked < 2; i++) {
          blocked = (await fixture.query("select count(*)::int as count from pg_stat_activity where datname='recovery_fixture' and query like 'select secret from user_mfa%' and wait_event_type='Lock'")).rows[0].count
          if (blocked < 2) await new Promise(resolve => setTimeout(resolve, 25))
        }
        assert.equal(blocked, 2)
        await barrier.query('commit')
        const result = await pendingLogin
        const rotated = await pendingRotation
        assert.ok([200, 400].includes(result.status))
        const active = (await activeCodes(user)).rows
        assert.equal(active.length, 10)
        assert.ok(rotated.codes.every(code => active.some(row => row.token_hash === recoveryHash(user, code))))
        const sessions = await withTenant(user.tenantId, client => client.query('select count(*)::int as count from refresh_tokens where tenant_id=$1', [user.tenantId]))
        assert.equal(sessions.rows[0].count, result.status === 200 ? 1 : 0)
      } finally {
        await barrier.query('rollback').catch(() => {}); barrier.release()
        await Promise.allSettled([pendingLogin, pendingRotation])
      }
      const fresh = await repository.createMfaChallenge(user.id, user.tokenVersion)
      const lot = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      await repository.createSession(user)
      await repository.revokeAllUserSessions(user)
      await assert.rejects(login(fresh, lot.codes[0]), /Token invalido/)
    })
    await t.test('membership revocation preserves proofs and purge-first cannot deadlock with login', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      await withTenant(user.tenantId, client => client.query("update tenant_memberships set status='inactive' where user_id=$1", [user.id]))
      assert.equal((await login(challenge, codes[0])).status, 400)
      const token = await fixture.query('select consumed_at from auth_email_tokens where token_hash=$1', [recoveryHash(user, codes[0])])
      assert.equal(token.rows[0].consumed_at, null)
      await withTenant(user.tenantId, client => client.query("update tenant_memberships set status='active' where user_id=$1", [user.id]))
      assert.equal((await login(challenge, codes[0])).status, 200)
      const fresh = await repository.createMfaChallenge(user.id, user.tokenVersion)
      await withTenant(user.tenantId, client => client.query("insert into tenant_deletion_requests(id,tenant_id,requested_by,scheduled_for) values ($1,$1,$2,now()-interval '1 day')", [user.tenantId, user.id]))
      const purge = await pool.connect()
      let pending
      try {
        await purge.query('begin')
        await purge.query("select set_config('app.tenant_id',$1,true)", [user.tenantId])
        await purge.query('select id from tenant_deletion_requests where tenant_id=$1 for update', [user.tenantId])
        pending = login(fresh, codes[1]); pending.catch(() => {})
        let observed = false
        for (let i = 0; i < 100 && !observed; i++) {
          observed = Boolean((await fixture.query("select 1 from pg_stat_activity where datname='recovery_fixture' and query like 'select id from tenant_deletion_requests%' and wait_event_type='Lock'")).rowCount)
          if (!observed) await new Promise(resolve => setTimeout(resolve, 25))
        }
        assert.equal(observed, true)
        await purge.query('delete from tenants where id=$1', [user.tenantId])
        await purge.query('commit')
        assert.equal((await pending).status, 400)
        assert.equal((await fixture.query('select id from tenants where id=$1', [user.tenantId])).rowCount, 0)
        assert.equal((await fixture.query('select consumed_at from auth_email_tokens where token_hash=$1', [recoveryHash(user, codes[1])])).rows[0].consumed_at, null)
      } finally {
        await purge.query('rollback').catch(() => {}); purge.release()
        await Promise.allSettled([pending])
      }
    })
    await t.test('an invalid proof spends only the challenge; explicit reset and session either commit or roll back together', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      for (const [recoveryCode, code, resetMfa] of [['invalid', undefined, false], [undefined, 'invalid', false], [undefined, createTotpCode(secret), true]]) {
        const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
        assert.equal((await login(challenge, recoveryCode, response(), code, resetMfa)).status, 400)
        await assert.rejects(login(challenge, codes[0]), /Token invalido/)
      }
      assert.equal((await activeCodes(user)).rows.length, 10)
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      await fixture.query(`create function fail_reset() returns trigger language plpgsql as $$ begin if new.action='mfa.disabled' then raise exception 'fixture reset failure'; end if; return new; end $$; create trigger fail_reset before insert on operational_audit_events for each row execute function fail_reset()`)
      try { await assert.rejects(login(challenge, codes[0], response(), undefined, true), /fixture reset failure/) }
      finally { await fixture.query('drop trigger fail_reset on operational_audit_events') }
      assert.equal(await repository.isUserMfaEnabled(user.id), true)
      assert.equal((await activeCodes(user)).rows.length, 10)
      const sessions = await withTenant(user.tenantId, client => client.query('select count(*)::int as count from refresh_tokens where tenant_id=$1', [user.tenantId]))
      assert.equal(sessions.rows[0].count, 0)
      const success = await login(challenge, codes[0], response(), undefined, true)
      assert.equal(success.status, 200)
      assert.equal(success.body.mfaReset, true)
      assert.ok(success.headers['Set-Cookie'])
      assert.equal(await repository.isUserMfaEnabled(user.id), false)
      assert.equal((await activeCodes(user)).rows.length, 0)
      await assert.rejects(login(challenge, codes[0], response(), undefined, true), /Token invalido/)
      const audit = await withTenant(user.tenantId, client => client.query("select action, details from operational_audit_events where action in ('mfa.disabled','mfa.recovery_code.used') order by id"))
      assert.equal(audit.rows.length, 2)
      assert.ok(audit.rows.every(row => !JSON.stringify(row.details).includes(codes[0])))
      await repository.enableUserMfa(user.id, secret, createTotpCode(secret))
      const fresh = await repository.createMfaChallenge(user.id, user.tokenVersion)
      assert.equal((await login(fresh, codes[1])).status, 400)
    })
    await t.test('reset and revoke reject an issued challenge without spending recovery or cancelling deletion', async () => {
      for (const action of ['reset', 'revoke']) {
        const user = await userFixture()
        const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
        const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
        await withTenant(user.tenantId, client => client.query("insert into tenant_deletion_requests(id,tenant_id,requested_by,scheduled_for) values ($1,$1,$2,now()+interval '1 day')", [user.tenantId, user.id]))
        if (action === 'reset') await repository.resetUserPassword(user.id, 'ReplacementPassword123!')
        else await repository.revokeAllUserSessions(user)
        await assert.rejects(login(challenge, undefined, response(), createTotpCode(secret)), /Token invalido/)
        await assert.rejects(login(challenge, codes[0], response(), undefined, true), /Token invalido/)
        assert.equal((await activeCodes(user)).rows.length, 10)
        const state = await withTenant(user.tenantId, client => client.query("select (select count(*)::int from refresh_tokens where tenant_id=$1 and revoked_at is null) sessions, (select status from tenant_deletion_requests) deletion", [user.tenantId]))
        assert.deepEqual(state.rows[0], { sessions: 0, deletion: 'pending' })
        const current = await repository.findActiveUserById(user.id)
        const fresh = await repository.createMfaChallenge(current.id, current.tokenVersion)
        assert.equal((await login(fresh, codes[0])).status, 200)
      }
    })
    await t.test('challenge issuance rejects a stale first factor after waiting for credential revocation', async () => {
      const user = await userFixture()
      const barrier = await pool.connect()
      let pending
      try {
        await barrier.query('begin')
        await barrier.query('select id from users where id::text=$1 for update', [user.id])
        pending = repository.createMfaChallenge(user.id, user.tokenVersion); pending.catch(() => {})
        await waitQuery('select tm.role, u.role as platform_role, u.token_version')
        await barrier.query('update users set token_version=token_version+1 where id::text=$1', [user.id])
        await barrier.query('commit')
        await assert.rejects(pending, /Token invalido/)
        assert.equal((await fixture.query("select 1 from auth_email_tokens where user_id=$1 and purpose='mfa_login'", [user.id])).rowCount, 0)
      } finally { await barrier.query('rollback').catch(() => {}); barrier.release(); await Promise.allSettled([pending]) }
    })
    await t.test('revocation first serializes before MFA consumption and preserves recovery proof', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      const barrier = await pool.connect()
      let revoked, pending
      try {
        await barrier.query('begin')
        await barrier.query('select user_id from user_mfa where user_id=$1 for update', [user.id])
        revoked = repository.revokeAllUserSessions(user); revoked.catch(() => {})
        await waitQuery('select user_id from user_mfa where user_id =')
        pending = login(challenge, codes[0]); pending.catch(() => {})
        await waitQuery('select secret from user_mfa')
        await barrier.query('commit')
        await revoked
        await assert.rejects(pending, /Token invalido/)
        assert.equal((await activeCodes(user)).rows.length, 10)
        assert.equal((await withTenant(user.tenantId, client => client.query('select count(*)::int as count from refresh_tokens where tenant_id=$1', [user.tenantId]))).rows[0].count, 0)
      } finally { await barrier.query('rollback').catch(() => {}); barrier.release(); await Promise.allSettled([revoked, pending]) }
    })
    await t.test('MFA login first commits before global revocation scans refresh, leaving no renewable session', async () => {
      const user = await userFixture()
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      let release, entered
      const gate = new Promise(resolve => { release = resolve })
      const observed = new Promise(resolve => { entered = resolve })
      const pending = repository.completeMfaLogin({ challengeToken: challenge.token, recoveryCode: codes[0] }, async (current, client) => {
        entered()
        await gate
        const session = await repository.createSession(current, undefined, undefined, client)
        await cancelTenantDeletionOnLogin(current, { headers: {}, socket: { remoteAddress: '127.0.0.1' } }, client)
        return session
      })
      pending.catch(() => {})
      let revoked
      try {
        await observed
        revoked = repository.revokeAllUserSessions(user); revoked.catch(() => {})
        await waitQuery('select user_id from user_mfa where user_id =')
        release()
        const session = await pending
        await revoked
        assert.equal((await withTenant(user.tenantId, client => client.query('select count(*)::int as count from refresh_tokens where tenant_id=$1 and revoked_at is null', [user.tenantId]))).rows[0].count, 0)
        assert.equal(await repository.validateAccessPayload({ sub: user.id, tenantId: user.tenantId, sid: session.sessionId, tokenVersion: user.tokenVersion }), null)
      } finally { release(); await Promise.allSettled([pending, revoked]) }
    })
    await t.test('concurrent password changes increment the credential version atomically', async () => {
      const user = await userFixture()
      await fixture.query('update users set password_hash=$1 where id::text=$2', [hashPassword('OriginalPassword123!'), user.id])
      const barrier = await pool.connect()
      let changes = []
      try {
        await barrier.query('begin')
        await barrier.query('select id from users where id::text=$1 for update', [user.id])
        changes = ['ReplacementOne123!', 'ReplacementTwo123!'].map(newPassword => repository.changeUserPassword(user, { currentPassword: 'OriginalPassword123!', newPassword }))
        changes.forEach(pending => pending.catch(() => {}))
        await waitQuery('update users\n', 2)
        await barrier.query('commit')
        const results = await Promise.all(changes)
        assert.deepEqual(results.map(result => result.tokenVersion).sort(), [1, 2])
        assert.equal((await repository.findActiveUserById(user.id)).tokenVersion, 2)
      } finally { await barrier.query('rollback').catch(() => {}); barrier.release(); await Promise.allSettled(changes) }
    })
    for (const first of ['revocation', 'password change']) await t.test(`password change and global revocation do not deadlock with ${first} first`, async t => {
      const user = await userFixture()
      await fixture.query('update users set password_hash=$1 where id::text=$2', [hashPassword('OriginalPassword123!'), user.id])
      await repository.createSession(user)
      const barrier = await pool.connect()
      let revoked, changed
      try {
        await barrier.query('begin')
        await barrier.query('select id from refresh_tokens where user_id=$1 for update', [user.id])
        const changePassword = () => repository.changeUserPassword(user, { currentPassword: 'OriginalPassword123!', newPassword: 'ReplacementPassword123!' })
        if (first === 'revocation') { revoked = repository.revokeAllUserSessions(user); revoked.catch(() => {}) }
        else { changed = changePassword(); changed.catch(() => {}) }
        await waitQuery('update refresh_tokens')
        if (first === 'revocation') { changed = changePassword(); changed.catch(() => {}) }
        else { revoked = repository.revokeAllUserSessions(user); revoked.catch(() => {}) }
        const locks = await waitLockCount(2)
        t.diagnostic(`Barrier observed queries: ${locks.map(row => row.query.trim().split(/\s+/).slice(0, 7).join(' ')).join(' | ')}`)
        await barrier.query('commit')
        const outcomes = await Promise.allSettled([revoked, changed])
        assert.deepEqual(outcomes.map(outcome => outcome.status === 'fulfilled' ? 'ok' : outcome.reason.code || outcome.reason.message), ['ok', 'ok'])
        assert.equal((await repository.findActiveUserById(user.id)).tokenVersion, 2)
        assert.equal((await withTenant(user.tenantId, client => client.query('select count(*)::int as count from refresh_tokens where tenant_id=$1 and revoked_at is null', [user.tenantId]))).rows[0].count, 0)
      } finally { await barrier.query('rollback').catch(() => {}); barrier.release(); await Promise.allSettled([revoked, changed]) }
    })
    await t.test('new tenant deletion cannot leave a renewable MFA session created after its refresh scan', async t => {
      const user = await userFixture()
      await fixture.query('update users set password_hash=$1 where id::text=$2', [hashPassword('OriginalPassword123!'), user.id])
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      let release, entered
      const gate = new Promise(resolve => { release = resolve })
      const observed = new Promise(resolve => { entered = resolve })
      const pending = repository.completeMfaLogin({ challengeToken: challenge.token, code: createTotpCode(secret) }, async (current, client) => {
        entered()
        await gate
        const session = await repository.createSession(current, undefined, undefined, client)
        const deletionCancelled = await cancelTenantDeletionOnLogin(current, { headers: {}, socket: { remoteAddress: '127.0.0.1' } }, client)
        return { ...session, deletionCancelled }
      })
      pending.catch(() => {})
      let deletion
      try {
        await observed
        deletion = requestTenantDeletion(user, { currentPassword: 'OriginalPassword123!', confirmation: 'EXCLUIR', acknowledgedCancellation: true }, { headers: {}, socket: { remoteAddress: '127.0.0.1' } }); deletion.catch(() => {})
        const locks = await waitLockCount(1)
        t.diagnostic(`Deletion waited on: ${locks.map(row => row.query.trim().split(/\s+/).slice(0, 9).join(' ')).join(' | ')}`)
        release()
        const [session] = await Promise.all([pending, deletion])
        const state = (await withTenant(user.tenantId, client => client.query("select (select status from tenant_deletion_requests where tenant_id=$1) as deletion, (select count(*)::int from refresh_tokens where tenant_id=$1 and revoked_at is null) as sessions", [user.tenantId]))).rows[0]
        t.diagnostic(`Final state: ${JSON.stringify(state)}, loginCancelledDeletion=${session.deletionCancelled}`)
        assert.deepEqual(state, { deletion: 'pending', sessions: 0 })
        assert.equal(session.deletionCancelled, false)
        await assert.rejects(repository.rotateRefreshToken(session.refreshToken), /Refresh token reutilizado/)
      } finally { release(); await Promise.allSettled([pending, deletion]) }
    })
    await t.test('new deletion first invalidates an MFA login waiting for its credential lock', async () => {
      const user = await userFixture()
      await fixture.query('update users set password_hash=$1 where id::text=$2', [hashPassword('OriginalPassword123!'), user.id])
      const { codes } = await repository.rotateUserMfaRecoveryCodes(user, createTotpCode(secret))
      const challenge = await repository.createMfaChallenge(user.id, user.tokenVersion)
      const previous = await repository.createSession(user)
      const barrier = await pool.connect()
      let deletion, pending
      try {
        await barrier.query('begin')
        await barrier.query('select id from refresh_tokens where user_id=$1 for update', [user.id])
        deletion = requestTenantDeletion(user, { currentPassword: 'OriginalPassword123!', confirmation: 'EXCLUIR', acknowledgedCancellation: true }, { headers: {}, socket: { remoteAddress: '127.0.0.1' } }); deletion.catch(() => {})
        await waitQuery('update refresh_tokens')
        pending = login(challenge, codes[0]); pending.catch(() => {})
        await waitQuery('select tm.role, u.role as platform_role, u.token_version')
        await barrier.query('commit')
        await deletion
        await assert.rejects(pending, /Token invalido/)
        const state = (await withTenant(user.tenantId, client => client.query("select (select status from tenant_deletion_requests) as deletion, (select count(*)::int from refresh_tokens where tenant_id=$1 and revoked_at is null) as sessions", [user.tenantId]))).rows[0]
        assert.deepEqual(state, { deletion: 'pending', sessions: 0 })
        assert.equal((await activeCodes(user)).rows.length, 10)
        assert.equal((await fixture.query('select consumed_at from auth_email_tokens where token_hash=$1', [hash(challenge.token)])).rows[0].consumed_at, null)
        assert.equal(await repository.validateAccessPayload({ sub: user.id, tenantId: user.tenantId, sid: previous.sessionId, tokenVersion: user.tokenVersion }), null)
      } finally { await barrier.query('rollback').catch(() => {}); barrier.release(); await Promise.allSettled([deletion, pending]) }
    })
  } finally { await pool.end(); await fixture.end() }
})

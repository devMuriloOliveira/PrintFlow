import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { resolve } from 'node:path'
import pg from 'pg'

const enabled = process.env.FILA_MFA_ATOMIC_TEST_PORT === '55449'
test('MFA cancellation and session commit or roll back together in isolated PostgreSQL', { skip: !enabled }, async () => {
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
  const { migrate } = await import('../src/db/migrate.js')
  const { pool } = await import('../src/db/pool.js')
  const { registerUser, enableUserMfa, createMfaChallenge, createSession } = await import('../src/repositories/authRepository.js')
  const { createTotpCode } = await import('../src/services/mfa.js')
  const { handleMfaLogin } = await import('../src/routes/auth.js')
  const request = body => Object.assign(Readable.from([JSON.stringify(body)]), { headers: {}, socket: { remoteAddress: '127.0.0.1' } })
  const response = () => ({ writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = JSON.parse(String(body)) } })
  try {
    await migrate()
    const user = await registerUser({ name: 'Fixture', company: 'Fixture', email: `atomic-${Date.now()}@example.test`, password: 'SenhaForte1!' })
    const secret = 'JBSWY3DPEHPK3PXP'
    await enableUserMfa(user.id, secret, createTotpCode(secret))
    await createSession(user)
    const deletionId = `fixture-${Date.now()}`
    await pool.query("insert into tenant_deletion_requests (id,tenant_id,requested_by,scheduled_for) values ($1,$2,$3,now()+interval '1 day')", [deletionId, user.tenantId, user.id])
    await pool.query("create or replace function fixture_fail_cancel_audit() returns trigger language plpgsql as $$ begin raise exception 'fixture audit failure'; end $$")
    await pool.query('drop trigger if exists fixture_fail_cancel on platform_tenant_deletion_audit')
    await pool.query('create trigger fixture_fail_cancel before insert on platform_tenant_deletion_audit for each row execute function fixture_fail_cancel_audit()')
    const first = await createMfaChallenge(user.id, user.tokenVersion)
    const failed = response()
    await assert.rejects(handleMfaLogin(request({ challengeToken: first.token, code: createTotpCode(secret) }), failed), /fixture audit failure/)
    assert.equal(failed.status, undefined)
    let state = await pool.query("select (select status from tenant_deletion_requests where id=$1) status, (select count(*)::int from refresh_tokens where tenant_id=$2 and revoked_at is null) sessions, (select count(*)::int from platform_tenant_deletion_audit where deletion_request_id=$1) audit, (select count(*)::int from operational_audit_events where tenant_id=$2 and action='tenant.deletion.cancelled') operational_audit", [deletionId, user.tenantId])
    assert.deepEqual(state.rows[0], { status: 'pending', sessions: 1, audit: 0, operational_audit: 0 })
    await pool.query('drop trigger fixture_fail_cancel on platform_tenant_deletion_audit')
    const second = await createMfaChallenge(user.id, user.tokenVersion)
    const success = response()
    await handleMfaLogin(request({ challengeToken: second.token, code: createTotpCode(secret) }), success)
    assert.equal(success.status, 200)
    assert.equal(success.body.deletionCancelled, true)
    assert.ok(success.headers['Set-Cookie'])
    assert.equal(success.body.user.id, user.id)
    state = await pool.query("select (select status from tenant_deletion_requests where id=$1) status, (select count(*)::int from refresh_tokens where tenant_id=$2 and revoked_at is null) sessions, (select count(*)::int from platform_tenant_deletion_audit where deletion_request_id=$1) audit, (select count(*)::int from operational_audit_events where tenant_id=$2 and action='tenant.deletion.cancelled') operational_audit", [deletionId, user.tenantId])
    assert.deepEqual(state.rows[0], { status: 'cancelled', sessions: 2, audit: 1, operational_audit: 1 })

    await pool.query("update tenant_deletion_requests set status='pending', cancelled_at=null where id=$1", [deletionId])
    const concurrentChallenge = await createMfaChallenge(user.id, user.tokenVersion)
    const responses = [response(), response()]
    const outcomes = await Promise.allSettled(responses.map(res => handleMfaLogin(request({ challengeToken: concurrentChallenge.token, code: createTotpCode(secret) }), res)))
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1)
    assert.equal(outcomes.filter(outcome => outcome.status === 'rejected').length, 1)
    assert.equal(responses.filter(res => res.status === 200 && res.headers['Set-Cookie']).length, 1)
    state = await pool.query("select (select status from tenant_deletion_requests where id=$1) status, (select count(*)::int from refresh_tokens where tenant_id=$2 and revoked_at is null) sessions, (select count(*)::int from platform_tenant_deletion_audit where deletion_request_id=$1) audit, (select count(*)::int from operational_audit_events where tenant_id=$2 and action='tenant.deletion.cancelled') operational_audit", [deletionId, user.tenantId])
    assert.deepEqual(state.rows[0], { status: 'cancelled', sessions: 3, audit: 2, operational_audit: 2 })

    // Reproduce the purge's database lock order without invoking file cleanup.
    const competing = await registerUser({ name: 'Fixture', company: 'Fixture', email: `atomic-race-${Date.now()}@example.test`, password: 'SenhaForte1!' })
    await enableUserMfa(competing.id, secret, createTotpCode(secret))
    const competingId = `race-${Date.now()}`
    await pool.query("insert into tenant_deletion_requests (id,tenant_id,requested_by,scheduled_for) values ($1,$2,$3,now()-interval '1 day')", [competingId, competing.tenantId, competing.id])
    const competingChallenge = await createMfaChallenge(competing.id, competing.tokenVersion)
    const purgeClient = await pool.connect()
    try {
      await purgeClient.query('begin')
      await purgeClient.query('select id from tenant_deletion_requests where id=$1 for update', [competingId])
      const competingResponse = response()
      const login = handleMfaLogin(request({ challengeToken: competingChallenge.token, code: createTotpCode(secret) }), competingResponse)
      login.catch(() => {})
      let waiting = false
      for (let i = 0; i < 100 && !waiting; i++) {
        const activity = await pool.query("select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and (query like '%update tenant_deletion_requests set status%' or query like '%select id from tenant_deletion_requests%for update%') limit 1")
        waiting = Boolean(activity.rowCount)
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(waiting, true, 'MFA must be waiting on the deletion request before the competing delete')
      const simulatedPurge = (async () => {
        try { await purgeClient.query('delete from tenants where id=$1', [competing.tenantId]); await purgeClient.query('commit') }
        catch (error) { await purgeClient.query('rollback'); throw error }
      })()
      const [loginOutcome, purgeOutcome] = await Promise.allSettled([login, simulatedPurge])
      assert.equal(purgeOutcome.status, 'fulfilled', 'the simulated purge must not deadlock with MFA')
      assert.equal(loginOutcome.status, 'rejected')
      assert.notEqual(loginOutcome.reason.code, '40P01')
      const remaining = await pool.query('select id from tenants where id=$1', [competing.tenantId])
      assert.equal(competingResponse.status, undefined)
      assert.equal(remaining.rowCount, 0)
    } finally { await purgeClient.query('rollback').catch(() => {}); purgeClient.release() }

    // Pause MFA after it has locked the request but before the refresh insert.
    const firstLogin = await registerUser({ name: 'Fixture', company: 'Fixture', email: `login-first-${Date.now()}@example.test`, password: 'SenhaForte1!' })
    await enableUserMfa(firstLogin.id, secret, createTotpCode(secret))
    const firstLoginId = `login-first-${Date.now()}`
    await pool.query("insert into tenant_deletion_requests (id,tenant_id,requested_by,scheduled_for) values ($1,$2,$3,now()-interval '1 day')", [firstLoginId, firstLogin.tenantId, firstLogin.id])
    const firstLoginChallenge = await createMfaChallenge(firstLogin.id, firstLogin.tokenVersion)
    await pool.query("create or replace function fixture_pause_refresh() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(412345678); return new; end $$")
    await pool.query('drop trigger if exists fixture_pause_refresh on refresh_tokens')
    await pool.query('create trigger fixture_pause_refresh before insert on refresh_tokens for each row execute function fixture_pause_refresh()')
    let barrier
    let purgeSecond
    try {
      barrier = await pool.connect()
      purgeSecond = await pool.connect()
      await barrier.query('select pg_advisory_lock(412345678)')
      const firstResponse = response()
      const loginFirst = handleMfaLogin(request({ challengeToken: firstLoginChallenge.token, code: createTotpCode(secret) }), firstResponse)
      loginFirst.catch(() => {})
      let loginWaiting = false
      for (let i = 0; i < 100 && !loginWaiting; i++) {
        const activity = await pool.query("select 1 from pg_stat_activity where datname=current_database() and wait_event='advisory' and query like '%insert into refresh_tokens%' limit 1")
        loginWaiting = Boolean(activity.rowCount)
        if (!loginWaiting) await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(loginWaiting, true)
      await purgeSecond.query('begin')
      const pid = (await purgeSecond.query('select pg_backend_pid() as pid')).rows[0].pid
      const lockRequest = purgeSecond.query("select id from tenant_deletion_requests where id=$1 and status='pending' for update", [firstLoginId])
      lockRequest.catch(() => {})
      let purgeWaiting = false
      for (let i = 0; i < 100 && !purgeWaiting; i++) {
        const blocked = await pool.query('select cardinality(pg_blocking_pids($1)) > 0 as blocked', [pid])
        purgeWaiting = blocked.rows[0].blocked
        if (!purgeWaiting) await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(purgeWaiting, true)
      await barrier.query('select pg_advisory_unlock(412345678)')
      await loginFirst
      const locked = await lockRequest
      assert.equal(locked.rowCount, 0)
      await purgeSecond.query('commit')
      assert.equal(firstResponse.status, 200)
      assert.equal(firstResponse.body.deletionCancelled, true)
      assert.ok(firstResponse.headers['Set-Cookie'])
      const outcome = await pool.query("select (select count(*)::int from tenants where id=$1) tenant, (select status from tenant_deletion_requests where id=$2) status, (select count(*)::int from refresh_tokens where tenant_id=$1 and revoked_at is null) sessions, (select count(*)::int from platform_tenant_deletion_audit where deletion_request_id=$2 and event_type='cancelled') audit", [firstLogin.tenantId, firstLoginId])
      assert.deepEqual(outcome.rows[0], { tenant: 1, status: 'cancelled', sessions: 1, audit: 1 })
    } finally {
      if (barrier) await barrier.query('select pg_advisory_unlock(412345678)').catch(() => {})
      if (purgeSecond) await purgeSecond.query('rollback').catch(() => {})
      barrier?.release(); purgeSecond?.release()
      await pool.query('drop trigger if exists fixture_pause_refresh on refresh_tokens')
    }
  } finally { await pool.end() }
})

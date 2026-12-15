import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'test-auth-secret-not-used-outside-tests'
process.env.DATA_ENCRYPTION_KEY = 'test-data-key-not-used-outside-tests'
process.env.WEBHOOK_SHARED_SECRET = 'test-webhook-secret-not-used-outside-tests'
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'
process.env.PLATFORM_SUPER_ADMIN_EMAILS = 'developer@example.test'
process.env.RESEND_API_KEY = ''
process.env.EMAIL_FROM = ''

const { pool } = await import('../src/db/pool.js')
const { hashPassword } = await import('../src/auth/password.js')
const { blindIndex, encryptField } = await import('../src/security/crypto.js')
const { createToken, verifyToken } = await import('../src/auth/token.js')
const { createTotpCode } = await import('../src/services/mfa.js')
const { createSession, findActiveUserByEmail, loginOrRegisterGoogleUser, loginUser, rotateRefreshToken, validateAccessPayload } = await import('../src/repositories/authRepository.js')
const { handleLogin, handleLogout, handleMe, handleMfaLogin, handlePasswordResetRequest, handleRefresh } = await import('../src/routes/auth.js')

const password = 'SenhaTeste123!'
const passwordHash = hashPassword(password)
const mfaSecret = 'JBSWY3DPEHPK3PXP'
const challengeToken = `auth_${'a'.repeat(43)}.0`
const challengeHash = createHash('sha256').update(challengeToken).digest('hex')
const fixture = ({ role = 'usuario', plan = 'free', email = 'member@example.test', platformRole = '', membershipStatus = 'active', userStatus = 'active', ...options } = {}) => {
  const state = {
    role, membershipStatus, userStatus, plan,
    subscription: { status: 'active', plan_code: plan, features: { team: plan !== 'free' }, limits: {}, ...options },
    inserts: 0, writes: [], scopes: [], unavailable: false, refreshRevoked: false, challengeConsumed: false,
    user: { id: '1', tenant_id: 'tenant-a', name: encryptField('Pessoa'), email: encryptField(email), email_hash: blindIndex(email), password_hash: passwordHash, email_verified_at: new Date(), role: platformRole || 'admin', platform_role: platformRole, status: userStatus, token_version: 0 }
  }
  const execute = async (sql, params = []) => {
    if (state.unavailable) throw new Error('DATABASE_UNAVAILABLE')
    if (sql.includes("set_config('app.tenant_id'")) state.scopes.push(params[0])
    if (sql.trim() === 'begin') state.challengeBeforeTransaction = state.challengeConsumed
    if (sql.trim() === 'rollback') state.challengeConsumed = state.challengeBeforeTransaction
    if (/^(begin|commit|rollback)$/.test(sql.trim()) || sql.includes('set_config')) return { rows: [], rowCount: 0 }
    if (sql.includes('from tenants tenant')) return { rows: [state.subscription], rowCount: 1 }
    if (sql.includes('join tenant_memberships tm')) {
      const validIdentity = params[0] === '1' && params[1] === 'tenant-a'
      const active = state.membershipStatus === 'active' && state.userStatus === 'active'
      const versionValid = params.length < 3 || params[2] === 0
      return { rows: validIdentity && active && versionValid ? [{ ...state.user, status: state.userStatus, role: state.role }] : [], rowCount: validIdentity && active ? 1 : 0 }
    }
    if (sql.includes('from refresh_tokens rt')) return { rows: [{ ...state.user, user_id: '1', session_id: 'session-existing', expires_at: new Date(Date.now() + 60_000), revoked_at: state.refreshRevoked ? new Date() : null }], rowCount: 1 }
    if (sql.includes('select role, status from tenant_memberships')) return { rows: [{ role: state.role, status: state.membershipStatus }], rowCount: 1 }
    if (sql.includes('from users where')) return { rows: [{ ...state.user, status: state.userStatus }], rowCount: 1 }
    if (sql.includes('from user_mfa')) return { rows: [{ secret: encryptField(mfaSecret) }], rowCount: 1 }
    if (sql.includes('select id from tenant_deletion_requests')) return { rows: [], rowCount: 0 }
    if (sql.includes("select user_id from auth_email_tokens") && sql.includes("purpose = 'mfa_login'")) {
      const active = params[0] === challengeHash && !state.challengeConsumed
      return { rows: active ? [{ user_id: '1' }] : [], rowCount: active ? 1 : 0 }
    }
    if (sql.includes('update auth_email_tokens') && sql.includes("purpose = 'mfa_login'")) {
      const active = params[0] === challengeHash && params[1] === '1' && !state.challengeConsumed
      if (active) state.challengeConsumed = true
      return { rows: active ? [{ user_id: '1' }] : [], rowCount: active ? 1 : 0 }
    }
    if (sql.includes('update auth_email_tokens')) return { rows: [{ user_id: '1' }], rowCount: 1 }
    if (sql.includes('insert into refresh_tokens')) { state.inserts++; return { rows: [], rowCount: 1 } }
    if (/^\s*(update|insert|delete)\b/.test(sql)) { state.writes.push(sql); return { rows: [], rowCount: 0 } }
    if (sql.includes('select session_id, user_id from refresh_tokens')) return { rows: [{ session_id: 'session-existing', user_id: '1' }], rowCount: 1 }
    throw new Error(`Consulta inesperada: ${sql}`)
  }
  pool.query = execute
  pool.connect = async () => ({ query: execute, release() {} })
  state.identity = { id: '1', tenantId: 'tenant-a', role, email, platformRole, tokenVersion: 0 }
  state.payload = { sub: '1', tenantId: 'tenant-a', sid: 'session-existing', tokenVersion: 0, role: 'owner', platformRole: 'platform_super_admin' }
  return state
}

const request = (body = {}, headers = {}) => {
  const req = Readable.from([JSON.stringify(body)])
  req.headers = headers
  req.socket = { remoteAddress: '127.0.0.1' }
  return req
}
const response = () => ({
  writeHead(status, headers) { this.status = status; this.headers = headers },
  end(data) { this.body = data ? JSON.parse(String(data)) : null }
})
const planBlocked = (error) => error.code === 'subscription_member_blocked' && /Owner|FREE/.test(error.message)

test('membro perde acesso de sessao existente no FREE e recupera no PRO sem alterar cadastro', async () => {
  const state = fixture({ plan: 'starter' })
  assert.equal((await validateAccessPayload(state.payload)).role, 'usuario')
  state.subscription.plan_code = 'free'
  assert.equal(await validateAccessPayload(state.payload), null)
  const res = response()
  await handleMe(request({}, { authorization: `Bearer ${createToken(state.identity, { sessionId: 'session-existing' })}` }), res)
  assert.equal(res.status, 401)
  state.subscription.plan_code = 'starter'
  assert.equal((await validateAccessPayload(state.payload)).role, 'usuario')
  assert.deepEqual(state.writes, [])
  assert.equal(state.inserts, 0)
  assert.ok(state.scopes.every(tenant => tenant === 'tenant-a'))
})

test('FREE bloqueia todos os papeis de equipe, mas Owner permanece autorizado', async () => {
  for (const role of ['admin', 'financeiro', 'producao', 'usuario']) {
    const state = fixture({ role })
    assert.equal(await validateAccessPayload(state.payload), null)
    await assert.rejects(createSession({ ...state.identity, role: 'owner' }), planBlocked)
    assert.equal(state.inserts, 0)
  }
  const state = fixture({ role: 'owner' })
  assert.equal((await validateAccessPayload(state.payload)).role, 'owner')
  await createSession(state.identity)
  assert.equal(state.inserts, 1)
})

test('login de membro FREE falha antes de criar sessao ou cancelar exclusao da empresa', async () => {
  const state = fixture()
  await assert.rejects(handleLogin(request({ email: state.identity.email, password }), response()), planBlocked)
  assert.equal(state.inserts, 0)
  assert.deepEqual(state.writes, [])
  state.subscription.plan_code = 'starter'
  assert.equal((await loginUser({ email: state.identity.email, password })).role, 'usuario')
})

test('Google bloqueia membro FREE antes de vincular subject ou verificar email', async () => {
  const state = fixture()
  await assert.rejects(loginOrRegisterGoogleUser({ subject: 'google-subject', email: state.identity.email }), planBlocked)
  assert.deepEqual(state.writes, [])
  state.subscription.plan_code = 'starter'
  assert.equal((await loginOrRegisterGoogleUser({ subject: 'google-subject', email: state.identity.email })).role, 'usuario')
  assert.ok(state.writes.some(sql => sql.includes('google_subject')))
})

test('renovacao FREE bloqueia membro sem consumir token e volta a funcionar no PRO', async () => {
  const state = fixture()
  await assert.rejects(handleRefresh(request({}, { cookie: 'printflow_refresh=old-token' }), response()), planBlocked)
  assert.equal(state.inserts, 0)
  assert.deepEqual(state.writes, [])
  state.subscription.plan_code = 'starter'
  const session = await rotateRefreshToken('old-token')
  assert.equal(session.user.role, 'usuario')
  assert.equal(state.inserts, 1)
  assert.ok(state.writes.some(sql => sql.includes('replaced_by_hash')))
})

test('MFA reconsulta membership real antes de emitir sessao e token', async () => {
  const state = fixture()
  await assert.rejects(handleMfaLogin(request({ challengeToken, code: createTotpCode(mfaSecret) }), response()), planBlocked)
  assert.equal(state.inserts, 0)
  assert.equal(state.challengeConsumed, false)
  state.subscription.plan_code = 'starter'
  const res = response()
  await handleMfaLogin(request({ challengeToken, code: createTotpCode(mfaSecret) }), res)
  assert.equal(res.status, 200)
  assert.equal(res.body.user.role, 'usuario')
  assert.equal(verifyToken(res.body.accessToken).role, 'usuario')
  assert.equal(state.challengeConsumed, true)
  await assert.rejects(handleMfaLogin(request({ challengeToken, code: createTotpCode(mfaSecret) }), response()), /Token invalido/)
  assert.equal(state.inserts, 1)
})

test('cancelamento agendado vencido aplica FREE mesmo antes do watchdog', async () => {
  const state = fixture({ plan: 'starter', cancel_at_period_end: true, current_period_end: new Date(Date.now() - 60_000) })
  assert.equal(await validateAccessPayload(state.payload), null)
  await assert.rejects(createSession(state.identity), planBlocked)
  state.subscription.current_period_end = new Date(Date.now() + 60_000)
  assert.equal((await validateAccessPayload(state.payload)).role, 'usuario')
})

test('planos legados e PRO read-only nao sao confundidos com FREE', async () => {
  for (const subscription of [{ status: 'paused', plan_code: 'starter' }, { status: null, plan_code: null, billing_enforcement_exempt: true }]) {
    const state = fixture()
    state.subscription = subscription
    assert.equal((await validateAccessPayload(state.payload)).role, 'usuario')
  }
})

test('excecao de desenvolvedor exige papel global e email obtidos do banco', async () => {
  const state = fixture({ email: 'developer@example.test', platformRole: 'platform_super_admin' })
  assert.equal((await validateAccessPayload(state.payload)).role, 'usuario')
  await createSession(state.identity)
  for (const config of [{ email: 'developer@example.test' }, { email: 'member@example.test', platformRole: 'platform_super_admin' }]) {
    const ordinary = fixture(config)
    await assert.rejects(createSession({ ...ordinary.identity, email: 'developer@example.test', platformRole: 'platform_super_admin', role: 'owner' }), planBlocked)
    assert.equal(await validateAccessPayload(ordinary.payload), null)
    assert.equal(ordinary.inserts, 0)
  }
})

test('membership inativo e tenant divergente nao emitem sessao mesmo para Owner', async () => {
  const state = fixture({ role: 'owner', membershipStatus: 'suspended' })
  await assert.rejects(createSession(state.identity), /Sessao invalida/)
  assert.equal(await validateAccessPayload(state.payload), null)
  state.membershipStatus = 'active'
  await assert.rejects(createSession({ ...state.identity, tenantId: 'tenant-b' }), /Sessao invalida/)
  assert.equal(state.inserts, 0)
})

test('falha na leitura da assinatura falha fechada sem criar sessao', async () => {
  const state = fixture()
  const connect = pool.connect
  pool.connect = async () => {
    const client = await connect()
    const execute = client.query
    client.query = (sql, params) => sql.includes('from tenants tenant') ? Promise.reject(new Error('DATABASE_UNAVAILABLE')) : execute(sql, params)
    return client
  }
  await assert.rejects(createSession(state.identity), /DATABASE_UNAVAILABLE/)
  await assert.rejects(validateAccessPayload(state.payload), /DATABASE_UNAVAILABLE/)
  assert.equal(state.inserts, 0)
})

test('logout e recuperacao de senha permanecem acessiveis ao membro FREE', async () => {
  const state = fixture()
  assert.equal((await findActiveUserByEmail(state.identity.email)).id, '1')
  const recovery = response()
  await handlePasswordResetRequest(request({ email: state.identity.email }), recovery)
  assert.equal(recovery.status, 202)
  const logout = response()
  await handleLogout(request({}, { cookie: 'printflow_refresh=old-token' }), logout)
  assert.equal(logout.status, 200)
  assert.match(logout.headers['Set-Cookie'], /Max-Age=0/)
  assert.ok(state.writes.some(sql => sql.includes('update refresh_tokens')))
})

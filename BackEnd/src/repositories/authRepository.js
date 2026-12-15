import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto'
import { env } from '../config/env.js'
import { createOpaqueId } from '../auth/token.js'
import { hashPassword, validatePasswordPolicy, verifyPassword } from '../auth/password.js'
import { hasDatabase, query, tenantQuery, withTenant } from '../db/pool.js'
import { blindIndex, blindIndexesForLookup, decryptField, encryptField } from '../security/crypto.js'
import { validCompanyDocument } from '../services/companyDocument.js'
import { writeAuditEvent } from '../services/operationalEvents.js'
import { generateMfaSecret, verifyTotpCode } from '../services/mfa.js'
import { resolveTenantEntitlement } from '../services/subscriptionEntitlements.js'

const memoryUsers = new Map()
const memoryUsersById = new Map()
const memoryRefreshTokens = new Map()
const memoryAuthTokens = new Map()
const memoryMfa = new Map()
const memoryMfaLocks = new Map()
const recoveryPurpose = 'mfa_recovery'
const recoveryError = () => Object.assign(new Error('Codigo MFA invalido.'), { code: 'mfa_proof_invalid' })
const normalizeRecoveryCode = code => String(code || '').trim().toLowerCase().replace(/-/g, '')
const recoveryHash = (userId, code) => authTokenHash(`${recoveryPurpose}:${userId}:${normalizeRecoveryCode(code)}`)

const withMemoryMfaLock = async (userId, callback) => {
  const key = String(userId)
  const previous = memoryMfaLocks.get(key) || Promise.resolve()
  let release
  const current = new Promise(resolve => { release = resolve })
  memoryMfaLocks.set(key, current)
  await previous
  try { return await callback() }
  finally { release(); if (memoryMfaLocks.get(key) === current) memoryMfaLocks.delete(key) }
}

// Lock order for login: deletion request -> factor -> user -> proofs -> new
// session. The shared user lock serializes credential revocation; the callback
// must not update existing refresh rows (revocation locks factor -> users ->
// refresh, sharing the factor mutex before its refresh snapshot).
const withMfaLock = async (user, callback, { login = false, privileged = false, tokenVersion } = {}) => {
  if (!hasDatabase) return withMemoryMfaLock(user.id, async () => {
    const mfa = memoryMfa.get(String(user.id))
    if (!mfa) throw recoveryError()
    if (tokenVersion !== undefined && Number(memoryUsersById.get(String(user.id))?.token_version) !== tokenVersion) throw new Error('Token invalido ou expirado.')
    return callback(null, mfa.secret)
  })
  return withTenant(user.tenantId, async client => {
    if (login) await client.query("select id from tenant_deletion_requests where tenant_id = $1 and status = 'pending' for update", [user.tenantId])
    const result = await client.query('select secret from user_mfa where user_id = $1 and enabled = true for update', [String(user.id)])
    if (!result.rows[0]) throw recoveryError()
    const identity = await client.query(`select tm.role, u.role as platform_role, u.token_version from users u
      join tenant_memberships tm on tm.tenant_id = u.tenant_id and tm.user_id = u.id
      join tenants t on t.id = u.tenant_id
      where u.id::text = $1 and u.tenant_id = $2 and u.status = 'active' and tm.status = 'active'${tokenVersion !== undefined ? ' for share of u' : ''}`, [String(user.id), user.tenantId])
    const current = identity.rows[0]
    if (!current || (privileged && current.role !== 'owner' && current.platform_role !== 'platform_super_admin')) throw recoveryError()
    if (tokenVersion !== undefined && Number(current.token_version) !== tokenVersion) throw new Error('Token invalido ou expirado.')
    return callback(client, decryptField(result.rows[0].secret))
  })
}

const invalidateMfaTokens = async (userId, client) => {
  if (!hasDatabase) {
    for (const entry of memoryAuthTokens.values()) if (entry.userId === String(userId) && [recoveryPurpose, 'mfa_login'].includes(entry.purpose) && !entry.consumedAt) entry.consumedAt = new Date()
    return
  }
  await client.query("update auth_email_tokens set consumed_at = clock_timestamp() where user_id = $1 and purpose in ('mfa_recovery', 'mfa_login') and consumed_at is null", [String(userId)])
}

const normalizeEmail = (email) => String(email || '').trim().toLowerCase()
const isConfiguredPlatformSuperAdmin = (email) => env.platformSuperAdminEmails.includes(normalizeEmail(email))
const refreshTokenHash = (token) => createHash('sha256').update(String(token || '')).digest('hex')
const createRefreshTokenValue = () => `refresh_${randomBytes(32).toString('base64url')}`
const refreshExpiresAt = () => new Date(Date.now() + env.refreshTokenTtlSeconds * 1000)
const authTokenHash = (token) => createHash('sha256').update(String(token || '')).digest('hex')
const authCodeHash = (userId, purpose, code) => createHmac('sha256', env.authSecret).update(`${purpose}:${userId}:${code}`).digest('hex')
const authTokenExpiresAt = () => new Date(Date.now() + 15 * 60 * 1000)

const sessionMetadata = (metadata = {}) => ({
  ipMasked: String(metadata.ipMasked || '').slice(0, 80),
  deviceLabel: String(metadata.deviceLabel || '').slice(0, 120),
  userAgent: String(metadata.userAgent || '').slice(0, 300)
})

const publicUser = (row) => ({
  id: String(row.id),
  tenantId: row.tenant_id,
  name: decryptField(row.name),
  email: decryptField(row.email),
  role: row.role,
  platformRole: row.platform_role || '',
  status: row.status,
  tokenVersion: Number(row.token_version || 0)
})

const publicUserFromPayload = (payload, user = {}) => ({
  id: String(payload.sub),
  tenantId: payload.tenantId,
  name: user.name || '',
  email: user.email || '',
  role: payload.role,
  platformRole: payload.platformRole || '',
  status: 'active',
  tokenVersion: Number(payload.tokenVersion || 0)
})

const createMemorySession = (user, sessionId = createOpaqueId('session'), metadata) => {
  const refreshToken = createRefreshTokenValue()
  const tokenHash = refreshTokenHash(refreshToken)
  memoryRefreshTokens.set(tokenHash, {
    tokenHash,
    sessionId,
    userId: String(user.id),
    tenantId: user.tenantId,
    expiresAt: refreshExpiresAt(),
    revokedAt: null,
    replacedByHash: null,
    ...sessionMetadata(metadata),
    createdAt: new Date(),
    lastSeenAt: new Date()
  })
  return { refreshToken, sessionId }
}

const revokeMemorySession = (sessionId) => {
  for (const entry of memoryRefreshTokens.values()) {
    if (entry.sessionId === sessionId && !entry.revokedAt) entry.revokedAt = new Date()
  }
}

const revokeAllMemoryUserSessions = (userId) => {
  for (const entry of memoryRefreshTokens.values()) {
    if (entry.userId === String(userId) && !entry.revokedAt) entry.revokedAt = new Date()
  }
}

const incrementMemoryTokenVersion = (userId) => {
  const user = memoryUsersById.get(String(userId))
  if (!user) return
  user.token_version = Number(user.token_version || 0) + 1
}

const canStartTenantSession = async (user, client = null) =>
  user.role === 'owner' || (await resolveTenantEntitlement(user.tenantId, client, user)).planCode !== 'free'

const assertTenantSessionAccess = async (user, client = null) => {
  if (await canStartTenantSession(user, client)) return
  const error = new Error('No plano FREE, somente o Owner pode acessar esta empresa. O acesso dos demais membros sera restabelecido quando o plano PRO estiver ativo.')
  error.code = 'subscription_member_blocked'
  throw error
}

const createDatabaseSession = async (user, sessionId = createOpaqueId('session'), metadata, existingClient) => {
  const create = async (client) => {
    // O papel recebido pode ter vindo de um desafio MFA ou de uma leitura anterior.
    // A emissao usa a identidade e a associacao atuais, inclusive para a excecao de desenvolvedor.
    const result = await client.query(
      `select u.id, u.tenant_id, u.name, u.email, tm.role,
      case when u.role = 'platform_super_admin' then u.role else '' end as platform_role,
      u.status, u.token_version
     from users u
     join tenant_memberships tm on tm.tenant_id = u.tenant_id and tm.user_id = u.id
     where u.id::text = $1 and u.tenant_id = $2 and u.status = 'active' and tm.status = 'active'
     limit 1`,
      [String(user.id), user.tenantId]
    )
    if (!result.rows[0]) throw new Error('Sessao invalida ou expirada')
    const currentUser = publicUser(result.rows[0])
    await assertTenantSessionAccess(currentUser, client)
    const refreshToken = createRefreshTokenValue()
    const tokenHash = refreshTokenHash(refreshToken)
    const context = sessionMetadata(metadata)
    await client.query(
      `insert into refresh_tokens (tenant_id, user_id, session_id, token_hash, expires_at, ip_masked, device_label, user_agent, last_seen_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
      [currentUser.tenantId, String(currentUser.id), sessionId, tokenHash, refreshExpiresAt(), context.ipMasked, context.deviceLabel, context.userAgent]
    )
    return { refreshToken, sessionId, user: currentUser }
  }
  return existingClient ? create(existingClient) : withTenant(user.tenantId, create)
}

export const createSession = async (user, sessionId, metadata, client) =>
  hasDatabase ? createDatabaseSession(user, sessionId, metadata, client) : createMemorySession(user, sessionId, metadata)

export const validateAccessPayload = async (payload) => {
  if (!payload?.sub || !payload?.tenantId || !payload?.sid) return null

  if (!hasDatabase) {
    const user = memoryUsersById.get(String(payload.sub))
    if (!user || user.status !== 'active') return null
    if (Number(user.token_version || 0) !== Number(payload.tokenVersion || 0)) return null

    const activeSession = [...memoryRefreshTokens.values()].some((entry) =>
      entry.sessionId === payload.sid &&
      entry.userId === String(payload.sub) &&
      !entry.revokedAt &&
      entry.expiresAt > new Date()
    )
    return activeSession ? publicUserFromPayload(payload, user) : null
  }

  const result = await tenantQuery(
    payload.tenantId,
    `select u.id, u.tenant_id, u.name, u.email, tm.role,
      case when u.role = 'platform_super_admin' then u.role else '' end as platform_role,
      u.status, u.token_version
     from users u
     join tenant_memberships tm on tm.tenant_id = u.tenant_id and tm.user_id = u.id
     where u.id = $1 and u.tenant_id = $2 and u.status = 'active'
       and tm.status = 'active'
       and u.token_version = $3
       and exists (
         select 1 from refresh_tokens rt
         where rt.user_id = u.id::text and rt.session_id = $4
           and rt.revoked_at is null and rt.expires_at > now()
       )
     limit 1`,
    [payload.sub, payload.tenantId, Number(payload.tokenVersion || 0), payload.sid]
  )

  if (!result.rows[0]) return null
  const user = publicUser(result.rows[0])
  return await canStartTenantSession(user) ? user : null
}

export const rotateRefreshToken = async (refreshToken, metadata) => {
  const tokenHash = refreshTokenHash(refreshToken)

  if (!hasDatabase) {
    const current = memoryRefreshTokens.get(tokenHash)
    if (!current || current.expiresAt <= new Date()) throw new Error('Refresh token invalido.')

    if (current.revokedAt) {
      revokeMemorySession(current.sessionId)
      incrementMemoryTokenVersion(current.userId)
      throw new Error('Refresh token reutilizado.')
    }

    const user = memoryUsersById.get(String(current.userId))
    if (!user || user.status !== 'active') throw new Error('Refresh token invalido.')
    const session = createMemorySession(publicUser(user), current.sessionId, metadata)
    current.revokedAt = new Date()
    current.replacedByHash = refreshTokenHash(session.refreshToken)
    return { user: publicUser(user), ...session }
  }

  const result = await query(
    `select rt.id, rt.tenant_id, rt.user_id, rt.session_id, rt.expires_at, rt.revoked_at,
      u.name, u.email, case when u.role = 'platform_super_admin' then u.role else '' end as platform_role, u.status, u.token_version
     from refresh_tokens rt
     join users u on u.id::text = rt.user_id and u.tenant_id = rt.tenant_id
     where rt.token_hash = $1
     limit 1`,
    [tokenHash]
  )
  const current = result.rows[0]
  if (!current || current.expires_at <= new Date() || current.status !== 'active') throw new Error('Refresh token invalido.')

  if (current.revoked_at) {
    await query('update refresh_tokens set revoked_at = coalesce(revoked_at, now()) where session_id = $1', [current.session_id])
    await query('update users set token_version = token_version + 1, updated_at = now() where id = $1', [current.user_id])
    throw new Error('Refresh token reutilizado.')
  }

  const membershipResult = await tenantQuery(
    current.tenant_id,
    `select role, status from tenant_memberships where tenant_id = $1 and user_id::text = $2 limit 1`,
    [current.tenant_id, current.user_id]
  )
  const membership = membershipResult.rows[0]
  if (!membership || membership.status !== 'active') throw new Error('Refresh token invalido.')

  const user = publicUser({
    id: current.user_id,
    tenant_id: current.tenant_id,
    name: current.name,
    email: current.email,
    role: membership.role,
    platform_role: current.platform_role,
    status: current.status,
    token_version: current.token_version
  })
  const session = await createDatabaseSession(user, current.session_id, metadata)
  await query(
    `update refresh_tokens set revoked_at = now(), replaced_by_hash = $1 where id = $2`,
    [refreshTokenHash(session.refreshToken), current.id]
  )
  return { user, ...session }
}

export const revokeRefreshSession = async (refreshToken) => {
  const tokenHash = refreshTokenHash(refreshToken)

  if (!hasDatabase) {
    const current = memoryRefreshTokens.get(tokenHash)
    if (!current) return
    revokeMemorySession(current.sessionId)
    incrementMemoryTokenVersion(current.userId)
    return
  }

  const result = await query('select session_id, user_id from refresh_tokens where token_hash = $1 limit 1', [tokenHash])
  const current = result.rows[0]
  if (!current) return
  await query('update refresh_tokens set revoked_at = coalesce(revoked_at, now()) where session_id = $1', [current.session_id])
  await query('update users set token_version = token_version + 1, updated_at = now() where id = $1', [current.user_id])
}

export const registerUser = async ({ name, email, password, company, document }) => {
  const normalizedEmail = normalizeEmail(email)
  const cleanName = String(name || '').trim()
  const companyName = String(company || cleanName || 'Filamind').trim()
  const documentValue = String(document || '').trim()
  const companyDocument = documentValue ? validCompanyDocument(documentValue) : null

  if (!cleanName) throw new Error('Informe o nome.')
  if (!normalizedEmail.includes('@')) throw new Error('Informe um e-mail valido.')
  if (documentValue && !companyDocument) throw new Error('Informe um CPF ou CNPJ valido.')
  const passwordPolicyError = validatePasswordPolicy(password)
  if (passwordPolicyError) throw new Error(passwordPolicyError)

  const tenantId = createOpaqueId('tenant')
  const passwordHash = hashPassword(password)
  const emailHash = blindIndex(normalizedEmail)

  if (!hasDatabase) {
    if (memoryUsers.has(normalizedEmail)) throw new Error('Este e-mail ja esta cadastrado.')
    const user = { id: createOpaqueId('user'), tenant_id: tenantId, name: cleanName, email: normalizedEmail, password_hash: passwordHash, role: 'owner', platform_role: isConfiguredPlatformSuperAdmin(normalizedEmail) ? 'platform_super_admin' : '', status: 'active', token_version: 0, email_verified_at: env.authRequireEmailVerification ? null : new Date() }
    memoryUsers.set(normalizedEmail, user)
    memoryUsersById.set(String(user.id), user)
    return publicUser(user)
  }

  const existing = await query('select id from users where email_hash = any($1::text[]) or email = $2 limit 1', [blindIndexesForLookup(normalizedEmail), normalizedEmail])
  if (existing.rowCount) throw new Error('Este e-mail ja esta cadastrado.')

  try {
    await query(
      `insert into tenants (id, name, document, document_hash, document_type, document_locked_at, email, is_initialized, billing_enforcement_exempt)
       values ($1, $2, $3, $4, $5, case when $4 <> '' then now() else null end, $6, false, false)
       on conflict (id) do nothing`,
      [tenantId, encryptField(companyName), encryptField(companyDocument?.digits || ''), companyDocument?.hash || '', companyDocument?.type || null, encryptField(normalizedEmail)]
    )
  } catch (error) {
    if (error?.code === '23505') throw new Error('Nao foi possivel concluir o cadastro com este CPF ou CNPJ.')
    throw error
  }

  let result
  try {
    result = await query(
      `insert into users (tenant_id, name, email, email_hash, password_hash, role, status, token_version)
       values ($1, $2, $3, $4, $5, $6, 'active', 0)
       returning id, tenant_id, name, email, role, status, token_version`,
      [tenantId, encryptField(cleanName), encryptField(normalizedEmail), emailHash, passwordHash, isConfiguredPlatformSuperAdmin(normalizedEmail) ? 'platform_super_admin' : 'admin']
    )
  } catch (error) {
    if (error?.code === '23505') throw new Error('Este e-mail ja esta cadastrado.')
    throw error
  }

  await tenantQuery(
    tenantId,
    `insert into tenant_memberships (tenant_id, user_id, role, status)
     values ($1, $2, 'owner', 'active')
     on conflict (tenant_id, user_id) do nothing`,
    [tenantId, result.rows[0].id]
  )

  await tenantQuery(
    tenantId,
    `insert into tenant_subscriptions (id, tenant_id, plan_id, status, billing_cycle, started_at, source)
     select $1, $2, id, 'active', 'manual', now(), 'manual'
       from platform_plans
      where code = 'free' and active = true
     on conflict (tenant_id) do nothing`,
    [`subscription_free_${tenantId}`, tenantId]
  )

  if (isConfiguredPlatformSuperAdmin(normalizedEmail)) {
    await query(`insert into platform_super_admins (user_id, email_hash) values ($1, $2) on conflict (user_id) do update set email_hash = excluded.email_hash, status = 'active', updated_at = now()`, [result.rows[0].id, emailHash])
  }

  await writeAuditEvent(tenantId, {
    action: 'membership.owner.granted', actorType: 'user', actorId: result.rows[0].id,
    entityType: 'membership', entityId: result.rows[0].id, details: { role: 'owner' }
  })

  return publicUser({
    ...result.rows[0],
    role: 'owner',
    platform_role: result.rows[0].role === 'platform_super_admin' ? 'platform_super_admin' : ''
  })
}

export const loginOrRegisterGoogleUser = async ({ subject, email, name, company, document }) => {
  const normalizedEmail = normalizeEmail(email)
  const cleanName = String(name || '').trim()
  const companyName = String(company || cleanName || 'Filamind').trim()
  const documentValue = String(document || '').trim()
  const companyDocument = documentValue ? validCompanyDocument(documentValue) : null

  if (!subject || !normalizedEmail.includes('@')) throw new Error('Conta Google invalida.')
  if (documentValue && !companyDocument) throw new Error('Informe um CPF ou CNPJ valido.')

  if (!hasDatabase) {
    const existing = [...memoryUsers.values()].find((user) => user.google_subject === subject || user.email === normalizedEmail)
    if (existing) {
      existing.google_subject = subject
      existing.email_verified_at = new Date()
      return publicUser(existing)
    }
    const user = { id: createOpaqueId('user'), tenant_id: createOpaqueId('tenant'), name: cleanName, email: normalizedEmail, password_hash: '', google_subject: subject, role: 'owner', platform_role: isConfiguredPlatformSuperAdmin(normalizedEmail) ? 'platform_super_admin' : '', status: 'active', token_version: 0, email_verified_at: new Date() }
    memoryUsers.set(normalizedEmail, user)
    memoryUsersById.set(String(user.id), user)
    return { user: publicUser(user), requiresCompanyProfile: !companyDocument }
  }

  const existing = await query(
    `select id, tenant_id, name, email, role, status, token_version,
      case when role = 'platform_super_admin' then role else '' end as platform_role
       from users where google_subject = $1 or email_hash = any($2::text[]) or email = $3 limit 1`,
    [subject, blindIndexesForLookup(normalizedEmail), normalizedEmail]
  )
  if (existing.rows[0]) {
    const row = existing.rows[0]
    if (row.status !== 'active') throw new Error('Esta conta nao possui uma empresa ativa.')
    const membership = await tenantQuery(row.tenant_id, 'select role, status from tenant_memberships where tenant_id = $1 and user_id = $2 limit 1', [row.tenant_id, row.id])
    if (!membership.rows[0] || membership.rows[0].status !== 'active') throw new Error('Esta conta nao possui uma empresa ativa.')
    const user = publicUser({ ...row, role: membership.rows[0].role })
    await assertTenantSessionAccess(user)
    await query('update users set google_subject = $1, email_verified_at = coalesce(email_verified_at, now()), updated_at = now() where id = $2', [subject, row.id])
    return user
  }

  const tenantId = createOpaqueId('tenant')
  const emailHash = blindIndex(normalizedEmail)
  await query(
    `insert into tenants (id, name, document, document_hash, document_type, document_locked_at, email, is_initialized, billing_enforcement_exempt)
     values ($1, $2, $3, $4, $5, case when $4 <> '' then now() else null end, $6, false, false)`,
    [tenantId, encryptField(companyName), encryptField(companyDocument?.digits || ''), companyDocument?.hash || '', companyDocument?.type || null, encryptField(normalizedEmail)]
  )
  const result = await query(
    `insert into users (tenant_id, name, email, email_hash, password_hash, google_subject, role, status, token_version, email_verified_at)
     values ($1, $2, $3, $4, '', $5, $6, 'active', 0, now())
     returning id, tenant_id, name, email, role, status, token_version`,
    [tenantId, encryptField(cleanName), encryptField(normalizedEmail), emailHash, subject, isConfiguredPlatformSuperAdmin(normalizedEmail) ? 'platform_super_admin' : 'admin']
  )
  await tenantQuery(tenantId, `insert into tenant_memberships (tenant_id, user_id, role, status) values ($1, $2, 'owner', 'active') on conflict (tenant_id, user_id) do nothing`, [tenantId, result.rows[0].id])
  await tenantQuery(tenantId, `insert into tenant_subscriptions (id, tenant_id, plan_id, status, billing_cycle, started_at, source) select $1, $2, id, 'active', 'manual', now(), 'manual' from platform_plans where code = 'free' and active = true on conflict (tenant_id) do nothing`, [`subscription_free_${tenantId}`, tenantId])
  await writeAuditEvent(tenantId, { action: 'membership.owner.granted', actorType: 'user', actorId: result.rows[0].id, entityType: 'membership', entityId: result.rows[0].id, details: { role: 'owner', provider: 'google' } })
  return { user: publicUser({ ...result.rows[0], role: 'owner', platform_role: isConfiguredPlatformSuperAdmin(normalizedEmail) ? 'platform_super_admin' : '' }), requiresCompanyProfile: !companyDocument }
}

export const loginUser = async ({ email, password }) => {
  const normalizedEmail = normalizeEmail(email)
  if (!normalizedEmail || !password) throw new Error('Informe e-mail e senha.')
  const emailHash = blindIndex(normalizedEmail)

  if (!hasDatabase) {
    const user = memoryUsers.get(normalizedEmail)
    if (!user || !verifyPassword(password, user.password_hash)) throw new Error('E-mail ou senha invalidos.')
    if (env.authRequireEmailVerification && !user.email_verified_at) throw new Error('Confirme seu e-mail antes de entrar.')
    return publicUser(user)
  }

  const result = await query(
    `select id, tenant_id, name, email, email_hash, password_hash, email_verified_at,
      case when role = 'platform_super_admin' then role else '' end as platform_role,
      status, token_version
     from users where (email_hash = any($1::text[]) or email = $2) and status = 'active' limit 1`,
    [blindIndexesForLookup(normalizedEmail), normalizedEmail]
  )
  const user = result.rows[0]
  if (!user || !verifyPassword(password, user.password_hash)) throw new Error('E-mail ou senha invalidos.')
  if (env.authRequireEmailVerification && !user.email_verified_at) throw new Error('Confirme seu e-mail antes de entrar.')

  const membershipResult = await tenantQuery(
    user.tenant_id,
    `select role, status from tenant_memberships where tenant_id = $1 and user_id = $2 limit 1`,
    [user.tenant_id, user.id]
  )
  const membership = membershipResult.rows[0]
  if (!membership || membership.status !== 'active') throw new Error('E-mail ou senha invalidos.')
  const sessionUser = publicUser({ ...user, role: membership.role })
  await assertTenantSessionAccess(sessionUser)

  if (!user.email_hash || user.email_hash !== emailHash || user.email === normalizedEmail) {
    await query(
      `update users set name = $1, email = $2, email_hash = $3, updated_at = now()
       where id = $4`,
      [encryptField(decryptField(user.name)), encryptField(normalizedEmail), emailHash, user.id]
    )
  }

  return sessionUser
}

export const createAuthEmailToken = async (userId, purpose) => {
  const token = `auth_${randomBytes(32).toString('base64url')}`
  const tokenHash = authTokenHash(token)
  const expiresAt = authTokenExpiresAt()
  if (!hasDatabase) {
    if (purpose !== 'verify_email') {
      for (const entry of memoryAuthTokens.values()) if (entry.userId === String(userId) && entry.purpose === purpose && !entry.consumedAt) entry.consumedAt = new Date()
    }
    memoryAuthTokens.set(tokenHash, { userId: String(userId), purpose, expiresAt, consumedAt: null, createdAt: new Date() })
    return { token, expiresAt }
  }
  if (purpose !== 'verify_email') await query('update auth_email_tokens set consumed_at = now() where user_id = $1 and purpose = $2 and consumed_at is null', [String(userId), purpose])
  await query('insert into auth_email_tokens (token_hash, user_id, purpose, expires_at) values ($1, $2, $3, $4)', [tokenHash, String(userId), purpose, expiresAt])
  return { token, expiresAt }
}

// Cadastro e reenvio compartilham a reserva antes de chamar o provedor.
// Tokens anteriores continuam validos ate expirar ou serem consumidos.
export const createEmailVerificationToken = async (userId) => {
  if (!hasDatabase) {
    const user = memoryUsersById.get(String(userId))
    if (!user || user.status !== 'active' || user.email_verified_at) return null
    const now = Date.now()
    if ([...memoryAuthTokens.values()].some(entry => entry.userId === String(userId)
      && entry.purpose === 'verify_email' && entry.createdAt?.getTime() > now - 60_000)) return null
    const token = `auth_${randomBytes(32).toString('base64url')}`
    const expiresAt = authTokenExpiresAt()
    memoryAuthTokens.set(authTokenHash(token), { userId: String(userId), purpose: 'verify_email', expiresAt, consumedAt: null, createdAt: new Date(now) })
    return { token, expiresAt, email: decryptField(user.email) }
  }
  const lookup = await query('select tenant_id from users where id::text = $1 and status = \'active\' limit 1', [String(userId)])
  const tenantId = lookup.rows[0]?.tenant_id
  if (!tenantId) return null
  return withTenant(tenantId, async client => {
    const result = await client.query('select email, email_verified_at, status from users where id::text = $1 and tenant_id = $2 for update', [String(userId), tenantId])
    const user = result.rows[0]
    if (!user || user.status !== 'active' || user.email_verified_at) return null
    const recent = await client.query(`select 1 from auth_email_tokens
      where user_id = $1 and purpose = 'verify_email'
        and created_at > clock_timestamp() - interval '60 seconds' limit 1`, [String(userId)])
    if (recent.rows.length) return null
    const token = `auth_${randomBytes(32).toString('base64url')}`
    const expiresAt = authTokenExpiresAt()
    await client.query(`insert into auth_email_tokens (token_hash, user_id, purpose, expires_at, created_at)
      values ($1, $2, 'verify_email', $3, clock_timestamp())`, [authTokenHash(token), String(userId), expiresAt])
    return { token, expiresAt, email: decryptField(user.email) }
  })
}

export const consumeAuthEmailToken = async (token, purpose) => {
  const tokenHash = authTokenHash(token)
  if (!hasDatabase) {
    const entry = memoryAuthTokens.get(tokenHash)
    if (!entry || entry.purpose !== purpose || entry.consumedAt || entry.expiresAt <= new Date()) throw new Error('Token invalido ou expirado.')
    entry.consumedAt = new Date()
    return entry.userId
  }
  const result = await query(`update auth_email_tokens set consumed_at = now() where token_hash = $1 and purpose = $2 and consumed_at is null and expires_at > now() returning user_id`, [tokenHash, purpose])
  if (!result.rows[0]) throw new Error('Token invalido ou expirado.')
  return String(result.rows[0].user_id)
}

export const createAuthEmailCode = async (userId, purpose) => {
  const code = String(randomInt(0, 100_000_000)).padStart(8, '0')
  const tokenHash = authCodeHash(userId, purpose, code)
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000)
  if (!hasDatabase) {
    for (const entry of memoryAuthTokens.values()) {
      if (entry.userId === String(userId) && entry.purpose === purpose && !entry.consumedAt) entry.consumedAt = new Date()
    }
    memoryAuthTokens.set(tokenHash, { userId: String(userId), purpose, expiresAt, consumedAt: null })
    return { code, expiresAt }
  }
  await query('update auth_email_tokens set consumed_at = now() where user_id = $1 and purpose = $2 and consumed_at is null', [String(userId), purpose])
  await query('insert into auth_email_tokens (token_hash, user_id, purpose, expires_at) values ($1, $2, $3, $4)', [tokenHash, String(userId), purpose, expiresAt])
  return { code, expiresAt }
}

export const consumeAuthEmailCode = async (userId, purpose, code) => {
  const normalizedCode = String(code || '').trim()
  if (!/^\d{8}$/.test(normalizedCode)) throw new Error('Codigo invalido ou expirado.')
  const tokenHash = authCodeHash(userId, purpose, normalizedCode)
  if (!hasDatabase) {
    const entry = memoryAuthTokens.get(tokenHash)
    if (!entry || entry.userId !== String(userId) || entry.purpose !== purpose || entry.consumedAt || entry.expiresAt <= new Date()) throw new Error('Codigo invalido ou expirado.')
    entry.consumedAt = new Date()
    return String(userId)
  }
  const result = await query(`update auth_email_tokens set consumed_at = now() where token_hash = $1 and user_id = $2 and purpose = $3 and consumed_at is null and expires_at > now() returning user_id`, [tokenHash, String(userId), purpose])
  if (!result.rows[0]) throw new Error('Codigo invalido ou expirado.')
  return String(result.rows[0].user_id)
}

export const markEmailVerified = async (userId) => {
  if (!hasDatabase) {
    const user = memoryUsersById.get(String(userId))
    if (!user) throw new Error('Usuario nao encontrado.')
    user.email_verified_at = user.email_verified_at || new Date()
    return
  }
  await query('update users set email_verified_at = coalesce(email_verified_at, now()), updated_at = now() where id::text = $1', [String(userId)])
}

export const resetUserPassword = async (userId, newPassword) => {
  const passwordError = validatePasswordPolicy(newPassword)
  if (passwordError) throw new Error(passwordError)
  if (!hasDatabase) {
    return withMemoryMfaLock(userId, async () => {
      const stored = memoryUsersById.get(String(userId))
      if (!stored) throw new Error('Usuario nao encontrado.')
      stored.password_hash = hashPassword(newPassword)
      revokeAllMemoryUserSessions(userId)
      incrementMemoryTokenVersion(userId)
      return publicUser(stored)
    })
  }
  const tokenVersion = await query(`update users set password_hash = $1, token_version = token_version + 1, updated_at = now() where id::text = $2 and status = 'active' returning id, tenant_id, name, email, role, case when role = 'platform_super_admin' then role else '' end as platform_role, status, token_version`, [hashPassword(newPassword), String(userId)])
  if (!tokenVersion.rows[0]) throw new Error('Usuario nao encontrado.')
  await query('update refresh_tokens set revoked_at = coalesce(revoked_at, now()) where user_id = $1 and revoked_at is null', [String(userId)])
  return publicUser(tokenVersion.rows[0])
}

export const findActiveUserByEmail = async (email) => {
  const normalizedEmail = normalizeEmail(email)
  if (!normalizedEmail) return null
  if (!hasDatabase) {
    const stored = memoryUsers.get(normalizedEmail)
    return stored ? publicUser(stored) : null
  }
  const result = await query(`select id, tenant_id, name, email, role, case when role = 'platform_super_admin' then role else '' end as platform_role, status, token_version from users where (email_hash = any($1::text[]) or email = $2) and status = 'active' limit 1`, [blindIndexesForLookup(normalizedEmail), normalizedEmail])
  return result.rows[0] ? publicUser(result.rows[0]) : null
}

export const findActiveUserById = async (userId) => {
  if (!hasDatabase) {
    const stored = memoryUsersById.get(String(userId))
    return stored ? publicUser(stored) : null
  }
  const result = await query(`select id, tenant_id, name, email, role, case when role = 'platform_super_admin' then role else '' end as platform_role, status, token_version from users where id::text = $1 and status = 'active' limit 1`, [String(userId)])
  return result.rows[0] ? publicUser(result.rows[0]) : null
}

export const createMfaSetup = (email) => {
  const secret = generateMfaSecret()
  return { secret, email: String(email || '') }
}

export const enableUserMfa = async (userId, secret, code) => {
  if (!verifyTotpCode(secret, code)) throw new Error('Codigo MFA invalido.')
  if (!hasDatabase) {
    return withMemoryMfaLock(userId, async () => {
      if (memoryMfa.has(String(userId))) throw new Error('MFA ja esta ativado. Desative-o antes de configurar outro autenticador.')
      await invalidateMfaTokens(userId)
      memoryMfa.set(String(userId), { secret })
    })
  }
  const user = await findActiveUserById(userId)
  if (!user) throw recoveryError()
  await withTenant(user.tenantId, async client => {
    const result = await client.query(`insert into user_mfa (user_id, secret, enabled) values ($1, $2, true) on conflict (user_id) do update set secret = excluded.secret, enabled = true, updated_at = now() where not user_mfa.enabled returning user_id`, [String(userId), encryptField(secret)])
    if (!result.rowCount) throw new Error('MFA ja esta ativado. Desative-o antes de configurar outro autenticador.')
    await invalidateMfaTokens(userId, client)
  })
}

export const disableUserMfa = async (userId, proof = {}) => {
  const user = await findActiveUserById(userId)
  if (!user) throw recoveryError()
  return withMfaLock(user, async (client, secret) => {
    let passwordHash = memoryUsersById.get(String(userId))?.password_hash
    if (client) passwordHash = (await client.query("select password_hash from users where id::text = $1 and tenant_id = $2 and status = 'active'", [String(userId), user.tenantId])).rows[0]?.password_hash
    const confirmed = (Boolean(proof.currentPassword) && verifyPassword(String(proof.currentPassword), passwordHash || '')) || verifyTotpCode(secret, proof.code)
    if (!confirmed) await consumeRecoveryProof(userId, proof.recoveryCode, client)
    await invalidateMfaTokens(userId, client)
    if (client) {
      await client.query('delete from user_mfa where user_id = $1', [String(userId)])
      await writeAuditEvent(user.tenantId, { action: 'mfa.disabled', actorType: 'user', actorId: userId, entityType: 'user', entityId: String(userId) }, client)
    } else memoryMfa.delete(String(userId))
  }, { privileged: true })
}

export const verifyUserCurrentPassword = async (userId, password) => {
  const candidate = String(password || '')
  if (!candidate) return false
  if (!hasDatabase) {
    const stored = memoryUsersById.get(String(userId))
    return Boolean(stored && verifyPassword(candidate, stored.password_hash))
  }
  const result = await query('select password_hash from users where id::text = $1 and status = \'active\' limit 1', [String(userId)])
  return Boolean(result.rows[0] && verifyPassword(candidate, result.rows[0].password_hash))
}

export const isUserMfaEnabled = async (userId) => {
  if (!hasDatabase) return memoryMfa.has(String(userId))
  const result = await query('select 1 from user_mfa where user_id = $1 and enabled = true limit 1', [String(userId)])
  return Boolean(result.rowCount)
}

export const createMfaChallenge = async (userId, expectedTokenVersion) => {
  if (!Number.isSafeInteger(expectedTokenVersion) || expectedTokenVersion < 0) throw new Error('Token invalido ou expirado.')
  const user = await findActiveUserById(userId)
  if (!user) throw recoveryError()
  const tokenVersion = expectedTokenVersion
  return withMfaLock(user, async client => {
    // The stored hash authenticates the version suffix as part of the opaque
    // token. A caller cannot upgrade an old challenge to a new version.
    const token = `auth_${randomBytes(32).toString('base64url')}.${tokenVersion}`
    const expiresAt = authTokenExpiresAt()
    if (!client) {
      for (const entry of memoryAuthTokens.values()) if (entry.userId === String(userId) && entry.purpose === 'mfa_login' && !entry.consumedAt) entry.consumedAt = new Date()
      memoryAuthTokens.set(authTokenHash(token), { userId: String(userId), purpose: 'mfa_login', expiresAt, consumedAt: null, createdAt: new Date() })
      return { token, expiresAt }
    }
    await client.query("update auth_email_tokens set consumed_at = clock_timestamp() where user_id = $1 and purpose = 'mfa_login' and consumed_at is null", [String(userId)])
    await client.query("insert into auth_email_tokens (token_hash, user_id, purpose, expires_at) values ($1, $2, 'mfa_login', $3)", [authTokenHash(token), String(userId), expiresAt])
    return { token, expiresAt }
  }, { tokenVersion })
}

export const consumeMfaChallenge = async (token) => consumeAuthEmailToken(token, 'mfa_login')

export const verifyUserMfa = async (userId, code) => {
  let secret = memoryMfa.get(String(userId))?.secret || ''
  if (hasDatabase) {
    const result = await query('select secret from user_mfa where user_id = $1 and enabled = true limit 1', [String(userId)])
    secret = result.rows[0] ? decryptField(result.rows[0].secret) : ''
  }
  return Boolean(secret && verifyTotpCode(secret, code))
}

export const userMfaRecoveryStatus = async user => {
  if (!hasDatabase) {
    const entries = [...memoryAuthTokens.values()].filter(entry => entry.userId === String(user.id) && entry.purpose === recoveryPurpose && !entry.consumedAt && entry.expiresAt > new Date())
    return { remaining: entries.length, expiresAt: entries[0]?.expiresAt.toISOString() || null }
  }
  const result = await tenantQuery(user.tenantId, "select count(*)::int as remaining, max(expires_at) as expires_at from auth_email_tokens where user_id = $1 and purpose = 'mfa_recovery' and consumed_at is null and expires_at > clock_timestamp()", [String(user.id)])
  return { remaining: result.rows[0].remaining, expiresAt: result.rows[0].expires_at?.toISOString() || null }
}

export const rotateUserMfaRecoveryCodes = async (user, code) => withMfaLock(user, async (client, secret) => {
  if (!verifyTotpCode(secret, code)) throw recoveryError()
  const codes = Array.from({ length: 10 }, () => randomBytes(16).toString('hex').match(/.{8}/g).join('-'))
  const expiresAt = new Date(Date.now() + 365 * 86400000)
  if (client) {
    await client.query("update auth_email_tokens set consumed_at = clock_timestamp() where user_id = $1 and purpose = 'mfa_recovery' and consumed_at is null", [String(user.id)])
    for (const recoveryCode of codes) await client.query("insert into auth_email_tokens (token_hash, user_id, purpose, expires_at) values ($1, $2, 'mfa_recovery', $3)", [recoveryHash(user.id, recoveryCode), String(user.id), expiresAt])
    await writeAuditEvent(user.tenantId, { action: 'mfa.recovery_codes.rotated', actorType: 'user', actorId: user.id, entityType: 'user', entityId: String(user.id), details: { count: 10 } }, client)
  } else {
    for (const entry of memoryAuthTokens.values()) if (entry.userId === String(user.id) && entry.purpose === recoveryPurpose && !entry.consumedAt) entry.consumedAt = new Date()
    for (const recoveryCode of codes) memoryAuthTokens.set(recoveryHash(user.id, recoveryCode), { userId: String(user.id), purpose: recoveryPurpose, expiresAt, consumedAt: null, createdAt: new Date() })
  }
  return { codes, expiresAt: expiresAt.toISOString(), remaining: 10 }
}, { privileged: true })

const consumeRecoveryProof = async (userId, code, client) => {
  if (!/^[a-f0-9]{32}$/.test(normalizeRecoveryCode(code))) throw recoveryError()
  const tokenHash = recoveryHash(userId, code)
  if (!client) {
    const entry = memoryAuthTokens.get(tokenHash)
    if (!entry || entry.userId !== String(userId) || entry.purpose !== recoveryPurpose || entry.consumedAt || entry.expiresAt <= new Date()) throw recoveryError()
    return entry
  }
  const result = await client.query("update auth_email_tokens set consumed_at = clock_timestamp() where token_hash = $1 and user_id = $2 and purpose = 'mfa_recovery' and consumed_at is null and expires_at > clock_timestamp() returning user_id", [tokenHash, String(userId)])
  if (!result.rowCount) throw recoveryError()
}

// The callback creates the session and cancels scheduled deletion with this
// same client. Throwing rolls back both proofs, session and cancellation.
export const completeMfaLogin = async ({ challengeToken, recoveryCode, code, resetMfa = false }, callback) => {
  const version = /^auth_[A-Za-z0-9_-]{43}\.(\d+)$/.exec(String(challengeToken || ''))
  if (!version || !Number.isSafeInteger(Number(version[1]))) throw new Error('Token invalido ou expirado.')
  const tokenHash = authTokenHash(challengeToken)
  const challenge = !hasDatabase ? memoryAuthTokens.get(tokenHash) : (await query("select user_id from auth_email_tokens where token_hash = $1 and purpose = 'mfa_login' and consumed_at is null and expires_at > clock_timestamp()", [tokenHash])).rows[0]
  const userId = challenge?.userId || challenge?.user_id
  const user = userId && await findActiveUserById(userId)
  if (!user || (!hasDatabase && (challenge.purpose !== 'mfa_login' || challenge.consumedAt || challenge.expiresAt <= new Date()))) throw new Error('Token invalido ou expirado.')
  return withMfaLock(user, async (client, secret) => {
    if (client) {
      const consumed = await client.query("update auth_email_tokens set consumed_at = clock_timestamp() where token_hash = $1 and user_id = $2 and purpose = 'mfa_login' and consumed_at is null and expires_at > clock_timestamp() returning user_id", [tokenHash, String(userId)])
      if (!consumed.rowCount) throw new Error('Token invalido ou expirado.')
    } else if (challenge.consumedAt || challenge.expiresAt <= new Date()) throw new Error('Token invalido ou expirado.')
    let entry
    try {
      if ((recoveryCode && code) || typeof resetMfa !== 'boolean' || (resetMfa && !recoveryCode)) throw recoveryError()
      entry = recoveryCode ? await consumeRecoveryProof(userId, recoveryCode, client) : null
      if (!recoveryCode && !verifyTotpCode(secret, code)) throw recoveryError()
    } catch (error) {
      if (error.code !== 'mfa_proof_invalid') throw error
      // Preserve the original one-attempt challenge contract, while keeping
      // valid proofs retryable when a later session/audit operation fails.
      if (!client) challenge.consumedAt = new Date()
      return { invalidProof: true }
    }
    const result = await callback(user, client)
    if (client && recoveryCode) await writeAuditEvent(user.tenantId, { action: 'mfa.recovery_code.used', actorType: 'user', actorId: userId, entityType: 'user', entityId: String(userId) }, client)
    if (resetMfa) {
      await invalidateMfaTokens(userId, client)
      if (client) {
        await client.query('delete from user_mfa where user_id = $1', [String(userId)])
        await writeAuditEvent(user.tenantId, { action: 'mfa.disabled', actorType: 'user', actorId: userId, entityType: 'user', entityId: String(userId), details: { recoveryLogin: true } }, client)
      } else memoryMfa.delete(String(userId))
    }
    if (!client) { if (entry) entry.consumedAt = new Date(); challenge.consumedAt = new Date() }
    return result
  }, { login: true, tokenVersion: Number(version[1]) })
}

export const changeUserPassword = async (user, { currentPassword, newPassword }) => {
  const current = String(currentPassword || '')
  const passwordError = validatePasswordPolicy(newPassword)

  if (!current) throw new Error('Informe a senha atual.')
  if (passwordError) throw new Error(passwordError)
  if (current === String(newPassword || '')) throw new Error('A nova senha deve ser diferente da senha atual.')

  if (!hasDatabase) {
    return withMemoryMfaLock(user.id, async () => {
      const stored = memoryUsersById.get(String(user.id))
      if (!stored || !verifyPassword(current, stored.password_hash)) throw new Error('Senha atual invalida.')

      stored.password_hash = hashPassword(newPassword)
      revokeAllMemoryUserSessions(stored.id)
      incrementMemoryTokenVersion(stored.id)
      return { ...publicUser(stored), tokenVersion: stored.token_version }
    })
  }

  return withTenant(user.tenantId, async (client) => {
    const result = await client.query(
      `select password_hash, token_version
         from users
        where id::text = $1 and tenant_id = $2 and status = 'active'
        limit 1`,
      [String(user.id), String(user.tenantId)]
    )
    const stored = result.rows[0]
    if (!stored || !verifyPassword(current, stored.password_hash)) throw new Error('Senha atual invalida.')

    const updated = await client.query(
      `update users
          set password_hash = $1, token_version = token_version + 1, updated_at = now()
        where id::text = $2 and tenant_id = $3
        returning token_version`,
      [hashPassword(newPassword), String(user.id), String(user.tenantId)]
    )
    const tokenVersion = Number(updated.rows[0].token_version)
    await client.query(
      `update refresh_tokens
          set revoked_at = coalesce(revoked_at, now())
        where tenant_id = $1 and user_id = $2 and revoked_at is null`,
      [String(user.tenantId), String(user.id)]
    )
    await writeAuditEvent(user.tenantId, {
      action: 'password.changed', actorType: 'user', actorId: user.id,
      entityType: 'user', entityId: String(user.id), details: { sessionsRevoked: true }
    }, client)

    return { ...user, tokenVersion }
  })
}

export const listUserSessions = async (user) => {
  if (!hasDatabase) {
    return [...memoryRefreshTokens.values()]
      .filter((entry) => entry.userId === String(user.id) && !entry.revokedAt && entry.expiresAt > new Date())
      .map((entry) => ({ sessionId: entry.sessionId, createdAt: entry.createdAt, expiresAt: entry.expiresAt, lastSeenAt: entry.lastSeenAt, deviceLabel: entry.deviceLabel, ipMasked: entry.ipMasked }))
  }
  const result = await tenantQuery(user.tenantId, `
    select distinct on (session_id) session_id, created_at, expires_at, last_seen_at, device_label, ip_masked
      from refresh_tokens
     where tenant_id = $1 and user_id = $2 and revoked_at is null and expires_at > now()
     order by session_id, created_at desc
  `, [user.tenantId, String(user.id)])
  return result.rows
    .sort((left, right) => new Date(right.last_seen_at) - new Date(left.last_seen_at))
    .map((row) => ({ sessionId: row.session_id, createdAt: row.created_at, expiresAt: row.expires_at, lastSeenAt: row.last_seen_at, deviceLabel: row.device_label, ipMasked: row.ip_masked }))
}

export const touchUserSession = async (user, sessionId, metadata) => {
  if (!sessionId) return
  const context = sessionMetadata(metadata)

  if (!hasDatabase) {
    for (const entry of memoryRefreshTokens.values()) {
      if (entry.sessionId === sessionId && entry.userId === String(user.id) && !entry.revokedAt) {
        entry.lastSeenAt = new Date()
        if (context.ipMasked) entry.ipMasked = context.ipMasked
        if (context.deviceLabel) entry.deviceLabel = context.deviceLabel
      }
    }
    return
  }

  await tenantQuery(user.tenantId, `
    update refresh_tokens
       set last_seen_at = now(),
           ip_masked = case when $4 <> '' then $4 else ip_masked end,
           device_label = case when $5 <> '' then $5 else device_label end,
           user_agent = case when $6 <> '' then $6 else user_agent end
     where tenant_id = $1 and user_id = $2 and session_id = $3 and revoked_at is null
  `, [user.tenantId, String(user.id), sessionId, context.ipMasked, context.deviceLabel, context.userAgent])
}

export const revokeUserSession = async (user, sessionId) => {
  if (!hasDatabase) throw new Error('Sessoes requerem DATABASE_URL.')
  const result = await tenantQuery(user.tenantId, `
    update refresh_tokens set revoked_at = coalesce(revoked_at, now())
     where tenant_id = $1 and user_id = $2 and session_id = $3 and revoked_at is null
     returning session_id
  `, [user.tenantId, String(user.id), String(sessionId || '')])
  if (!result.rowCount) throw new Error('Sessao nao encontrada')
  await writeAuditEvent(user.tenantId, { action: 'session.revoked', actorType: 'user', actorId: user.id, entityType: 'session', entityId: sessionId })
}

export const revokeAllUserSessions = async (user) => {
  if (!hasDatabase) throw new Error('Sessoes requerem DATABASE_URL.')
  await withTenant(user.tenantId, async (client) => {
    // Serialize with challenge issuance/completion before the refresh scan.
    // Keep users -> refresh order, also used by password changes and deletion.
    await client.query('select user_id from user_mfa where user_id = $1 for update', [String(user.id)])
    await client.query(`update users set token_version = token_version + 1, updated_at = now() where id::text = $1`, [String(user.id)])
    await client.query(`update refresh_tokens set revoked_at = coalesce(revoked_at, now()) where tenant_id = $1 and user_id = $2 and revoked_at is null`, [user.tenantId, String(user.id)])
    await writeAuditEvent(user.tenantId, { action: 'sessions.revoked_all', actorType: 'user', actorId: user.id, entityType: 'session', entityId: String(user.id) }, client)
  })
}

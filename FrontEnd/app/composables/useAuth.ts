type AuthUser = {
  id: string
  tenantId: string
  name: string
  email: string
  role: string
  status: string
  platformRole?: string
}

type AuthResponse = {
  user: AuthUser
  accessToken?: string
  token?: string
  deletionCancelled?: boolean
  requiresCompanyProfile?: boolean
  verificationRequired?: boolean
  mfaRequired?: boolean
  challengeToken?: string
  recoveryCodeUsed?: boolean
  mfaReset?: boolean
}

export type MfaRecoveryStatus = { remaining: number; expiresAt: string | null }

export type AuthSession = { sessionId: string; createdAt: string; expiresAt: string; lastSeenAt: string; deviceLabel: string; ipMasked: string }

let logoutTimer: ReturnType<typeof setTimeout> | undefined
let restoreInFlight: Promise<void> | null = null

const decodeTokenExpiresAt = (token: string) => {
  try {
    const payload = token.split('.')[1]
    if (!payload) return 0

    const padded = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
    const parsed = JSON.parse(atob(padded))
    return Number(parsed.exp || 0) * 1000
  } catch {
    return 0
  }
}

export const useAuth = () => {
  const config = useRuntimeConfig()
  const apiBase = String(config.public.apiBase || '').replace(/\/$/, '')
  const token = useState<string>('auth-token', () => '')
  const user = useState<AuthUser | null>('auth-user', () => null)
  const expiresAt = useState<number>('auth-expires-at', () => 0)
  const ready = useState('auth-ready', () => false)
  const tenantDeletionCancelled = useState('tenant-deletion-cancelled', () => false)

  const apiUrl = (path: string) => `${apiBase}${path}`

  const clearSession = () => {
    token.value = ''
    user.value = null
    expiresAt.value = 0
    if (logoutTimer) clearTimeout(logoutTimer)
    logoutTimer = undefined

  }

  const sessionIsExpired = () => !expiresAt.value || expiresAt.value <= Date.now()

  const scheduleLogout = () => {
    if (!process.client) return
    if (logoutTimer) clearTimeout(logoutTimer)

    const delay = expiresAt.value - Date.now()
    if (delay <= 0) {
      void refreshSession().catch(() => {
        clearSession()
        void navigateTo('/login')
      })
      return
    }

    logoutTimer = setTimeout(() => {
      void refreshSession().catch(() => {
        clearSession()
        void navigateTo('/login')
      })
    }, delay)
  }

  const setSession = (session: AuthResponse) => {
    const accessToken = session.accessToken || session.token || ''
    const tokenExpiresAt = decodeTokenExpiresAt(accessToken)

    token.value = accessToken
    user.value = session.user
    expiresAt.value = tokenExpiresAt || Date.now() + 15 * 60 * 1000
    if (process.client) {
      scheduleLogout()
    }
  }

  const refreshSession = async (options: { timeout?: number } = {}) => {
    const session = await $fetch<AuthResponse>(apiUrl('/api/auth/refresh'), {
      method: 'POST',
      credentials: 'include',
      timeout: options.timeout
    })
    setSession(session)
    return session.user
  }

  const completeMfaLogin = async (challengeToken: string, code: string, recoveryCode = '', resetMfa = false) => {
    const body = recoveryCode ? { challengeToken, recoveryCode, ...(resetMfa ? { resetMfa: true } : {}) } : { challengeToken, code }
    const session = await $fetch<AuthResponse>(apiUrl('/api/auth/mfa/login'), { method: 'POST', body, credentials: 'include' })
    setSession(session)
    tenantDeletionCancelled.value = Boolean(session.deletionCancelled)
    return { user: session.user, mfaReset: Boolean(session.mfaReset) }
  }

  const setupMfa = () => $fetch<{ secret: string; otpauthUri: string }>(apiUrl('/api/auth/mfa/setup'), { method: 'POST', headers: authHeaders.value })
  const mfaStatus = () => $fetch<{ enabled: boolean; recoveryCodes?: MfaRecoveryStatus }>(apiUrl('/api/auth/mfa/status'), { headers: authHeaders.value })
  const enableMfa = (secret: string, code: string) => $fetch(apiUrl('/api/auth/mfa/enable'), { method: 'POST', headers: authHeaders.value, body: { secret, code } })
  const disableMfa = (currentPassword: string, code: string, recoveryCode = '') => $fetch(apiUrl('/api/auth/mfa/disable'), { method: 'POST', headers: authHeaders.value, body: { currentPassword, code, ...(recoveryCode ? { recoveryCode } : {}) } })
  const generateMfaRecoveryCodes = (code: string) => $fetch<MfaRecoveryStatus & { codes: string[] }>(apiUrl('/api/auth/mfa/recovery-codes'), { method: 'POST', headers: authHeaders.value, body: { code } })

  const restore = async () => {
    if (!process.client) return

    if (ready.value) {
      if (token.value && user.value && expiresAt.value) scheduleLogout()
      return
    }

    if (restoreInFlight) return restoreInFlight

    restoreInFlight = (async () => {
      try {
        // Render can take a few seconds to wake on the first request. Keep the
        // shell visible while waiting, but do not leave navigation hanging.
        await refreshSession({ timeout: 12_000 })
      } catch {
        clearSession()
      } finally {
        ready.value = true
        restoreInFlight = null
      }
    })()

    return restoreInFlight
  }

  const login = async (email: string, password: string) => {
    const session = await $fetch<AuthResponse>(apiUrl('/api/auth/login'), {
      method: 'POST',
      body: { email, password },
      credentials: 'include'
    })
    if (session.mfaRequired) return { mfaRequired: true, challengeToken: session.challengeToken || '' }
    setSession(session)
    tenantDeletionCancelled.value = Boolean(session.deletionCancelled)
    return session.user
  }

  const loginWithGoogle = async (credential: string, payload: { company?: string; document?: string } = {}) => {
    const session = await $fetch<AuthResponse & { googleSignupRequired?: boolean; profile?: { name: string; email: string } }>(apiUrl('/api/auth/google'), {
      method: 'POST', body: { credential, ...payload }, credentials: 'include'
    })
    if (session.mfaRequired) return { mfaRequired: true, challengeToken: session.challengeToken || '', requiresCompanyProfile: false }
    setSession(session)
    return { mfaRequired: false, challengeToken: '', user: session.user, requiresCompanyProfile: Boolean(session.requiresCompanyProfile) }
  }

  const register = async (payload: { name: string; email: string; password: string; company: string; document?: string }) => {
    const session = await $fetch<AuthResponse>(apiUrl('/api/auth/register'), {
      method: 'POST',
      body: payload,
      credentials: 'include'
    })
    if (session.accessToken || session.token) setSession(session)
    return session
  }

  const resendEmailVerification = (email: string) => $fetch<{ message: string }>(apiUrl('/api/auth/verify-email/resend'), {
    method: 'POST', body: { email }
  })

  const acceptInvitation = async (payload: { token: string; name: string; password: string }) => {
    const session = await $fetch<AuthResponse>(apiUrl('/api/auth/invitations/accept'), { method: 'POST', body: payload, credentials: 'include' })
    setSession(session)
    tenantDeletionCancelled.value = Boolean(session.deletionCancelled)
    return session.user
  }

  const listSessions = () => $fetch<AuthSession[]>(apiUrl('/api/auth/sessions'), { headers: authHeaders.value })
  const revokeSession = (sessionId: string) => $fetch(apiUrl(`/api/auth/sessions/${encodeURIComponent(sessionId)}`), { method: 'DELETE', headers: authHeaders.value })
  const revokeAllSessions = () => $fetch(apiUrl('/api/auth/sessions/revoke-all'), { method: 'POST', headers: authHeaders.value })
  const requestPasswordChangeCode = (currentPassword: string) => $fetch<{ status: string }>(apiUrl('/api/auth/change-password/request-code'), {
    method: 'POST', headers: authHeaders.value, body: { currentPassword }
  })
  const confirmPasswordChange = async (currentPassword: string, newPassword: string, code: string) => {
    const session = await $fetch<AuthResponse>(apiUrl('/api/auth/change-password/confirm'), {
      method: 'POST', headers: authHeaders.value, body: { currentPassword, newPassword, code }, credentials: 'include'
    })
    if (session.accessToken || session.token) setSession(session)
    return session.user
  }

  const requestTenantDeletion = (currentPassword: string) => $fetch<{ scheduledFor: string }>(apiUrl('/api/auth/tenant-deletion-request'), {
    method: 'POST', headers: authHeaders.value,
    body: { currentPassword, confirmation: 'EXCLUIR', acknowledgedCancellation: true }
  })

  const logout = async () => {
    try {
      await $fetch(apiUrl('/api/auth/logout'), {
        method: 'POST',
        credentials: 'include'
      })
    } catch {
      // Local logout still proceeds if the session is already invalid server-side.
    }
    clearSession()
    await navigateTo('/login')
  }

  const authHeaders = computed(() => token.value && !sessionIsExpired() ? { Authorization: `Bearer ${token.value}` } : {})

  return {
    token,
    user,
    expiresAt,
    ready,
    tenantDeletionCancelled,
    isAuthenticated: computed(() => Boolean(token.value && user.value && !sessionIsExpired())),
    authHeaders,
    clearSession,
    restore,
    refreshSession,
    login,
    loginWithGoogle,
    completeMfaLogin,
    setupMfa,
    mfaStatus,
    enableMfa,
    disableMfa,
    generateMfaRecoveryCodes,
    register,
    resendEmailVerification,
    acceptInvitation,
    listSessions,
    revokeSession,
    revokeAllSessions,
    requestPasswordChangeCode,
    confirmPasswordChange,
    requestTenantDeletion,
    logout
  }
}

export const useSubscriptionAccess = () => {
  const auth = useAuth()
  const { getSubscriptionAccess } = useAppData()
  const storedAccess = useState<Awaited<ReturnType<typeof getSubscriptionAccess>> | null>('subscription-access', () => null)
  const accessOwner = useState('subscription-access-owner', () => '')
  const identity = () => auth.user.value ? JSON.stringify([auth.user.value.tenantId, auth.user.value.id]) : ''
  const access = computed(() => identity() && accessOwner.value === identity() ? storedAccess.value : null)
  const loading = useState('subscription-access-loading', () => false)
  const loaded = useState('subscription-access-loaded', () => false)
  const error = useState<string | null>('subscription-access-error', () => null)
  const isDeveloper = computed(() => access.value?.status === 'developer')
  const isFree = computed(() => access.value?.planCode === 'free')
  const isLimitReached = (resource: string) => {
    const usage = access.value?.usage?.[resource]
    return Boolean(isFree.value && usage && usage.used >= usage.limit)
  }

  const load = async (force = false) => {
    const owner = identity()
    if (!owner) return
    if (loading.value) {
      if (!force && accessOwner.value === owner) return
      await new Promise<void>((resolve) => {
        const stop = watch(loading, (active) => {
          if (!active) {
            stop()
            resolve()
          }
        })
      })
      return load(true)
    }
    if (accessOwner.value !== owner) storedAccess.value = null
    accessOwner.value = owner
    loading.value = true
    loaded.value = false
    error.value = null
    try {
      const result = await getSubscriptionAccess()
      if (identity() === owner) storedAccess.value = result
    } catch {
      if (identity() === owner) {
        storedAccess.value = null
        error.value = 'Não foi possível consultar o plano agora.'
      }
    }
    finally { loaded.value = identity() === owner; loading.value = false }
  }

  const refreshAfterLimitError = async (error: unknown) => {
    const apiError = error as { data?: { error?: string }; message?: string }
    const message = apiError?.data?.error || apiError?.message || ''
    if (!/plano atual permite no maximo/i.test(String(message))) return false
    await load(true)
    return true
  }

  const isLocked = (to: string) => {
    if (!isFree.value) return false
    if (to.startsWith('/marketplaces')) return access.value?.features.marketplaces === false
    return false
  }

  return { access, loading, loaded, error, isFree, isDeveloper, load, refreshAfterLimitError, isLocked, isLimitReached, upgradePath: '/perfil?upgrade=1' }
}

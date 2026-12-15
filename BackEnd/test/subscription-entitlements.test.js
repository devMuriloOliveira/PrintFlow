import assert from 'node:assert/strict'
import test from 'node:test'

process.env.DATABASE_URL = ''
process.env.PLATFORM_SUPER_ADMIN_EMAILS = 'developer@example.com'
process.env.PLATFORM_DEVELOPER_EMAILS = ''

const {
  canUseSubscriptionRequest,
  effectiveSubscriptionForEntitlement,
  entitlementFromSubscription,
  isPlatformDeveloper,
  resolveTenantEntitlement,
  assertTenantRequestEntitlement,
  subscriptionAccessFromEntitlement,
  subscriptionFeatureForRequest,
  subscriptionCancellationDeadline,
  supportsSubscriptionFeature
} = await import('../src/services/subscriptionEntitlements.js')
const { subscriptionTransition } = await import('../src/jobs/subscriptionWatchdog.js')

test('empresa sem assinatura configurada preserva o acesso atual', () => {
  const entitlement = entitlementFromSubscription()

  assert.equal(entitlement.configured, false)
  assert.equal(entitlement.mode, 'full')
  assert.equal(canUseSubscriptionRequest({ method: 'POST', pathname: '/api/orders', entitlement }), true)
  assert.equal(supportsSubscriptionFeature(entitlement, 'advancedReports'), true)
})

test('empresa nova sem checkout fica somente leitura ate iniciar a assinatura', () => {
  const entitlement = entitlementFromSubscription(null, false)

  assert.equal(entitlement.configured, false)
  assert.equal(entitlement.status, 'payment_required')
  assert.equal(entitlement.mode, 'read_only')
  assert.equal(canUseSubscriptionRequest({ method: 'POST', pathname: '/api/orders', entitlement }), false)
  assert.equal(canUseSubscriptionRequest({ method: 'POST', pathname: '/api/support/requests', entitlement }), true)
})

test('status financeiro sem plano FREE fica somente leitura e preserva suporte', () => {
  const entitlement = entitlementFromSubscription({
    status: 'past_due',
    limits: { users: 3 },
    features: { advancedReports: false }
  })

  assert.equal(entitlement.mode, 'read_only')
  assert.equal(canUseSubscriptionRequest({ method: 'GET', pathname: '/api/orders', entitlement }), true)
  assert.equal(canUseSubscriptionRequest({ method: 'POST', pathname: '/api/support/requests', entitlement }), true)
  assert.equal(canUseSubscriptionRequest({ method: 'POST', pathname: '/api/orders', entitlement }), false)
  assert.equal(supportsSubscriptionFeature(entitlement, 'advancedReports'), false)
})

test('FREE permite a operacao manual e bloqueia somente recursos PRO', () => {
  const entitlement = entitlementFromSubscription({
    status: 'active',
    plan_code: 'free',
    limits: { clients: 20, products: 10, ordersMonthly: 15, printers: 1, filaments: 5, goals: 1 },
    features: { coreOperations: true, marketplaces: false, advancedReports: false, manualPrinters: true, agent: false, team: false }
  }, false)

  assert.equal(entitlement.mode, 'full')
  assert.equal(entitlement.limits.clients, 20)
  assert.equal(supportsSubscriptionFeature(entitlement, 'coreOperations'), true)
  assert.equal(supportsSubscriptionFeature(entitlement, 'manualPrinters'), true)
  assert.equal(supportsSubscriptionFeature(entitlement, 'agent'), false)
  assert.equal(supportsSubscriptionFeature(entitlement, 'advancedReports'), false)
  assert.equal(canUseSubscriptionRequest({ method: 'GET', pathname: '/api/orders', entitlement }), true)
})

test('cancelamento agendado mantem PRO ate a data paga e depois entrega FREE', () => {
  const subscription = {
    status: 'active',
    plan_code: 'starter',
    cancel_at_period_end: true,
    current_period_end: '2026-11-06T16:26:30.000Z',
    limits: { products: 100 },
    features: { agent: true },
    free_plan_code: 'free',
    free_plan_limits: { products: 10 },
    free_plan_features: { agent: false }
  }
  const beforeEnd = effectiveSubscriptionForEntitlement(subscription, new Date('2026-11-06T16:26:29.999Z'))
  const afterEnd = effectiveSubscriptionForEntitlement(subscription, new Date('2026-11-06T16:26:30.000Z'))

  assert.equal(subscriptionCancellationDeadline(subscription), subscription.current_period_end)
  assert.equal(entitlementFromSubscription(beforeEnd).mode, 'full')
  assert.equal(beforeEnd.plan_code, 'starter')
  assert.equal(afterEnd.status, 'cancelled')
  assert.equal(afterEnd.plan_code, 'free')
  assert.equal(afterEnd.limits.products, 10)
  assert.equal(supportsSubscriptionFeature(entitlementFromSubscription(afterEnd), 'agent'), false)
})

test('resumo de acesso expoe somente limites, recursos e uso do tenant', () => {
  const entitlement = entitlementFromSubscription({
    status: 'active', plan_code: 'free', limits: { products: 10 }, features: { agent: false }
  })
  const access = subscriptionAccessFromEntitlement(entitlement, { products: { used: 8, limit: 10 } })

  assert.deepEqual(access, {
    planCode: 'free', status: 'active', mode: 'full',
    features: { agent: false }, limits: { products: 10 }, usage: { products: { used: 8, limit: 10 } }
  })
})

test('PRO mantem acesso durante grace, mas nao quando o provider encerra o acesso', () => {
  const grace = entitlementFromSubscription({ plan_code: 'starter', status: 'grace', features: { agent: true } }, false)
  const paused = entitlementFromSubscription({ plan_code: 'free', status: 'paused', features: { agent: false } }, false)

  assert.equal(grace.mode, 'full')
  assert.equal(supportsSubscriptionFeature(grace, 'agent'), true)
  assert.equal(paused.mode, 'full')
  assert.equal(supportsSubscriptionFeature(paused, 'agent'), false)
})

test('Agent e bloqueado pelo resolvedor central, independentemente da rota do frontend', () => {
  assert.equal(subscriptionFeatureForRequest({ method: 'GET', pathname: '/api/agents' }), 'agent')
  assert.equal(subscriptionFeatureForRequest({ method: 'POST', pathname: '/api/agent-commands' }), 'agent')
  assert.equal(subscriptionFeatureForRequest({ method: 'POST', pathname: '/api/print-jobs/123/start' }), 'agent')
  assert.equal(subscriptionFeatureForRequest({ method: 'POST', pathname: '/api/printers' }), 'manualPrinters')
  assert.equal(subscriptionFeatureForRequest({ method: 'POST', pathname: '/api/orders' }), 'coreOperations')
})

test('resumo de relatorio nao exige PRO, exportacao exige recurso avancado', () => {
  assert.equal(subscriptionFeatureForRequest({ method: 'GET', pathname: '/api/reports/summary' }), null)
  assert.equal(subscriptionFeatureForRequest({ method: 'GET', pathname: '/api/reports/financial-export' }), 'advancedReports')
  const free = entitlementFromSubscription({ status: 'active', plan_code: 'free', features: { advancedReports: false } })
  const pro = entitlementFromSubscription({ status: 'active', plan_code: 'starter', features: { advancedReports: true } })
  assert.equal(supportsSubscriptionFeature(free, 'advancedReports'), false)
  assert.equal(supportsSubscriptionFeature(pro, 'advancedReports'), true)
})

test('vinculo de produto a venda de marketplace exige recurso PRO', () => {
  const feature = subscriptionFeatureForRequest({ method: 'POST', pathname: '/api/marketplace-orders/123/link-product' })
  const free = entitlementFromSubscription({ status: 'active', plan_code: 'free', features: { marketplaces: false } })
  const pro = entitlementFromSubscription({ status: 'active', plan_code: 'starter', features: { marketplaces: true } })

  assert.equal(feature, 'marketplaces')
  assert.equal(supportsSubscriptionFeature(free, feature), false)
  assert.equal(supportsSubscriptionFeature(pro, feature), true)
  assert.equal(subscriptionFeatureForRequest({ method: 'GET', pathname: '/api/marketplace-orders' }), null)
})

test('somente administrador da lista configurada recebe acesso individual', async () => {
  assert.equal(isPlatformDeveloper({ platformRole: 'platform_super_admin', email: 'developer@example.com' }), true)
  assert.equal(isPlatformDeveloper({ platformRole: 'platform_super_admin', email: 'outro@example.com' }), false)
  assert.equal(isPlatformDeveloper({ platformRole: '', email: 'developer@example.com' }), false)
  const admin = { platformRole: 'platform_super_admin', email: 'DEVELOPER@example.com' }
  const access = await resolveTenantEntitlement('tenant-a', null, admin)
  assert.equal(access.status, 'developer')
  assert.deepEqual(access.limits, {})
  assert.equal(supportsSubscriptionFeature(access, 'advancedReports'), true)
  assert.equal(supportsSubscriptionFeature(access, 'agent'), true)
  assert.equal((await assertTenantRequestEntitlement({ tenantId: 'tenant-a', method: 'POST', pathname: '/api/orders', user: admin })).status, 'developer')
  assert.notEqual((await resolveTenantEntitlement('tenant-a', null, { platformRole: '', email: 'member@example.com' })).status, 'developer')
})

test('watchdog apenas encerra carencia e nunca usa vencimento local para cobrar', () => {
  const now = new Date('2026-09-10T12:00:00.000Z')

  assert.equal(subscriptionTransition({ status: 'trial', trial_ends_at: '2026-09-10T11:59:59.000Z' }, now), null)
  assert.equal(subscriptionTransition({ status: 'active', current_period_end: '2026-09-10T11:59:59.000Z' }, now), null)
  assert.equal(subscriptionTransition({ status: 'grace', grace_ends_at: '2026-09-10T11:59:59.000Z' }, now), 'paused')
  assert.equal(subscriptionTransition({ status: 'grace', grace_ends_at: '2026-09-11T12:00:00.000Z' }, now), null)
  assert.equal(subscriptionTransition({ status: 'active', provider: 'mercado_pago', cancel_at_period_end: true, current_period_end: '2026-09-10T11:59:59.000Z' }, now), 'cancelled')
  assert.equal(subscriptionTransition({ status: 'active', provider: 'mercado_pago', cancel_at_period_end: true, current_period_end: '2026-09-11T12:00:00.000Z' }, now), null)
})

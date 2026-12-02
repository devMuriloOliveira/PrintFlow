<script setup lang="ts">
import { notificationDestination } from '~/utils/notificationDestination'
import type { OperationalNotification } from '~/composables/useOperationalNotifications'

const { unreadCount, loading, refreshNotifications } = useOperationalNotifications()
const { notify } = useUi()
const auth = useAuth()
const config = useRuntimeConfig()
const { settings } = useAppData()
const pageSize = 25
const page = ref(0)
const history = ref<OperationalNotification[]>([])
const historyLoading = ref(false)
const historyError = ref(false)
const failedPage = ref(0)
const hasNext = ref(false)
let historyRequest = 0
const notifications = computed(() => {
  const preferences = (settings.value?.preferences || {}) as Record<string, unknown>
  return history.value.filter((notification) => {
    if (notification.type.startsWith('print.') || notification.type.startsWith('agent.')) return preferences.productionAlerts !== false
    if (notification.type.startsWith('marketplace.')) return preferences.marketplaceAlerts !== false
    return true
  })
})
const loadHistory = async (targetPage = page.value) => {
  if (!auth.authHeaders.value.Authorization) return
  const request = ++historyRequest
  historyLoading.value = true
  historyError.value = false
  try {
    const rows = await $fetch<OperationalNotification[]>(`${String(config.public.apiBase || '').replace(/\/$/, '')}/api/operational-notifications`, {
      headers: auth.authHeaders.value, query: { limit: pageSize + 1, offset: targetPage * pageSize }
    })
    if (request !== historyRequest) return
    history.value = rows.slice(0, pageSize)
    hasNext.value = rows.length > pageSize
    page.value = targetPage
  } catch {
    if (request === historyRequest) { historyError.value = true; failedPage.value = targetPage }
  } finally {
    if (request === historyRequest) historyLoading.value = false
  }
}
const openNotification = (notification: OperationalNotification) => {
  const destination = notificationDestination(notification.type)
  if (!notification.readAt) {
    void $fetch(`${String(config.public.apiBase || '').replace(/\/$/, '')}/api/operational-notifications/${encodeURIComponent(notification.id)}/read`, {
      method: 'POST', headers: auth.authHeaders.value, body: {}
    }).then(() => {
      notification.readAt = new Date().toISOString()
      void refreshNotifications()
    }).catch(() => notify('Não foi possível marcar a notificação como lida.', 'info'))
  }
  if (destination) void navigateTo(destination)
}
const health = ref<{ offlineAgents: number; activePrints: number; queuedPrints: number; pendingConfirmations: number; pendingAlerts: number; integrationsWithError: number; checkedAt: string } | null>(null)
const healthLoading = ref(false)

const severityClass = (severity: string) => ({
  success: 'badge--green', warning: 'badge--orange', error: 'badge--red', info: 'badge--blue'
}[severity] || 'badge--blue')

const severityLabel = (severity: string) => ({
  success: 'Concluído', warning: 'Atenção', error: 'Erro', info: 'Informação'
}[severity] || 'Informação')

const notificationTime = (value: string) => new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short', timeStyle: 'short'
}).format(new Date(value))

const refreshHealth = async () => {
  if (!auth.authHeaders.value.Authorization || healthLoading.value) return
  healthLoading.value = true
  try {
    health.value = await $fetch<NonNullable<typeof health.value>>(`${String(config.public.apiBase || '').replace(/\/$/, '')}/api/operational-health`, { headers: auth.authHeaders.value })
  } catch {
    health.value = null
  } finally {
    healthLoading.value = false
  }
}
const refreshAll = () => { void refreshNotifications(); void refreshHealth(); void loadHistory(page.value) }
onMounted(() => { refreshAll() })
</script>

<template>
  <div>
    <PageHeader title="Notificações" subtitle="Acompanhe eventos de produção, marketplaces e operação.">
      <template #actions><button class="btn" :disabled="loading || healthLoading" @click="refreshAll">{{ loading || healthLoading ? 'Atualizando...' : 'Atualizar' }}</button></template>
    </PageHeader>

    <PanelCard title="Saúde operacional" subtitle="Resumo do ambiente da sua empresa, sem expor dados técnicos sensíveis." style="margin-bottom:12px">
      <div class="stat-strip">
        <div class="stat-box"><small>Impressões ativas</small><strong>{{ health?.activePrints ?? '-' }}</strong></div>
        <div class="stat-box"><small>Na fila</small><strong>{{ health?.queuedPrints ?? '-' }}</strong></div>
        <div class="stat-box"><small>Agents offline</small><strong :class="{ 'money-negative': (health?.offlineAgents || 0) > 0 }">{{ health?.offlineAgents ?? '-' }}</strong></div>
        <div class="stat-box"><small>Alertas pendentes</small><strong :class="{ 'money-negative': (health?.pendingAlerts || 0) > 0 }">{{ health?.pendingAlerts ?? '-' }}</strong></div>
      </div>
      <small v-if="health" style="display:block;margin-top:10px;color:var(--muted)">Atualizado em {{ notificationTime(health.checkedAt) }} · {{ health.pendingConfirmations }} confirmação(ões) pendente(s) · {{ health.integrationsWithError }} integração(ões) com atenção.</small>
    </PanelCard>

    <PanelCard title="Central de notificações" :subtitle="unreadCount ? `${unreadCount} não lida${unreadCount === 1 ? '' : 's'} entre as recentes` : 'Nenhuma não lida entre as recentes'">
      <div v-if="historyError" role="alert" class="empty-state"><div><h3>Não foi possível carregar o histórico</h3><button class="btn" type="button" @click="loadHistory(failedPage)">Tentar novamente</button></div></div>
      <div v-else-if="historyLoading && !history.length" class="empty-state"><div><h3>Consultando notificações</h3></div></div>
      <div v-else-if="!notifications.length" class="empty-state"><div><div class="empty-state__icon"><UiIcon name="bell" /></div><h3>Nenhuma notificação nesta página</h3><p>Outras páginas podem conter avisos anteriores.</p></div></div>
      <div v-else class="notification-list">
        <button v-for="notification in notifications" :key="notification.id" class="notification-row" type="button" :class="{ 'notification-row--read': notification.readAt }" @click="openNotification(notification)">
          <span class="notification-row__icon"><UiIcon name="bell" :size="18" /></span>
          <span class="notification-row__content"><strong>{{ notification.title }}</strong><small>{{ notification.message || 'Sem detalhes adicionais.' }}</small><small v-if="notificationDestination(notification.type)">Abrir área →</small></span>
          <span class="notification-row__meta"><span class="badge" :class="severityClass(notification.severity)">{{ severityLabel(notification.severity) }}</span><small>{{ notificationTime(notification.createdAt) }}</small></span>
        </button>
      </div>
      <div class="notification-pagination" aria-label="Paginação do histórico">
        <button class="btn" type="button" :disabled="page === 0 || historyLoading" @click="loadHistory(page - 1)">Anterior</button>
        <span>Página {{ page + 1 }}</span>
        <button class="btn" type="button" :disabled="!hasNext || historyLoading" @click="loadHistory(page + 1)">Próxima</button>
      </div>
    </PanelCard>
  </div>
</template>

<style scoped>
.notification-pagination { display: flex; align-items: center; justify-content: center; gap: 12px; flex-wrap: wrap; margin-top: 16px; }
.notification-list { display: grid; gap: 8px; }
.notification-row { width: 100%; display: grid; grid-template-columns: 38px minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 13px; border: 1px solid #e5eaf2; border-radius: 10px; background: #fff; text-align: left; cursor: pointer; }
.notification-row:not(.notification-row--read) { border-left: 3px solid var(--blue); }.notification-row--read { opacity: .68; }
.notification-row__icon { display: grid; place-items: center; width: 38px; height: 38px; color: var(--blue); background: var(--blue-soft); border-radius: 9px; }.notification-row__content { min-width: 0; display: grid; gap: 3px; }.notification-row__content small, .notification-row__meta small { color: var(--muted); }.notification-row__meta { display: grid; justify-items: end; gap: 5px; font-size: 11px; }
@media (max-width: 640px) { .notification-row { grid-template-columns: 34px minmax(0, 1fr); }.notification-row__meta { grid-column: 2; justify-items: start; grid-auto-flow: column; justify-content: start; }.notification-row__icon { width: 34px; height: 34px; } }
</style>

<script setup lang="ts">
const { loadDashboardSummary, setOnboardingPrinterMode } = useAppData()
const { unreadCount } = useOperationalNotifications()
const { notify } = useUi()
const summary = ref<DashboardSummary>(emptyDashboardSummary())
const pending = ref(true)
const loadError = ref('')
const hasSummary = ref(false)
const refreshing = ref(false)
const lastUpdated = ref<Date | null>(null)
const today = new Date()
const selectedPeriod = ref({ year: today.getFullYear(), months: [today.getMonth() + 1] })
const periodForm = reactive({ year: selectedPeriod.value.year, months: [...selectedPeriod.value.months] })
const periodDialog = ref<HTMLDialogElement | null>(null)
const periodButton = ref<HTMLButtonElement | null>(null)
const monthNames = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
const validPeriod = computed(() => Number.isInteger(periodForm.year) && periodForm.year >= 1 && periodForm.year <= 9998 && periodForm.months.length > 0 && periodForm.months.every(month => Number.isInteger(month) && month >= 1 && month <= 12))
const periodLabel = computed(() => `${selectedPeriod.value.months.map(month => monthNames[month - 1]).join(', ')} de ${selectedPeriod.value.year}`)
const showFinancials = computed(() => hasSummary.value && !pending.value && !loadError.value)
let summaryRequest = 0
const savingOnboardingMode = ref(false)

const revenueLabels = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez']
const totals = computed(() => summary.value.totals)
const monthlyRevenue = computed(() => summary.value.monthlyRevenue.map(value => value / 1000))
const monthlyExpenses = computed(() => summary.value.monthlyExpenses.map(value => value / 1000))
const productPerformance = computed(() => summary.value.productPerformance)
const expenseSegments = computed(() => summary.value.expenseSegments)
const alerts = computed(() => summary.value.goals.filter(g => g.target > 0).map(g => ({ icon: 'target', title: g.name, text: `${percent(Math.min(g.current / g.target * 100, 100))} da meta`, badge: g.status, cls: 'badge--green' })))
const operationalPrinters = computed(() => summary.value.queuePrinters)
const orderStageSummary = computed(() => {
  const counts = summary.value.orderStages
  return [
    { label: 'Aguardando', count: counts.awaiting, color: '#f59e0b' },
    { label: 'Produção', count: counts.production, color: '#1768f2' },
    { label: 'Envio', count: counts.shipping, color: '#0da566' },
    { label: 'Concluídos', count: counts.completed, color: '#7c3aed' }
  ]
})
const lowStockItems = computed(() => [...summary.value.lowStockItems].sort((a, b) => a.remaining - b.remaining).slice(0, 5))
const operationalAlerts = computed(() => [
  ...summary.value.offlinePrinters.map(printer => ({ icon: 'printer', title: `${printer.name} offline`, text: 'Confira a conexão antes de iniciar a produção.', badge: 'Offline', cls: 'badge--red', to: '/impressoras' })),
  ...summary.value.maintenancePrinters.map(printer => ({ icon: 'wrench', title: `${printer.name} em manutenção`, text: 'Verifique a disponibilidade antes de iniciar a fila.', badge: 'Atenção', cls: 'badge--orange', to: '/impressoras' })),
  ...summary.value.overdueOrders.map(order => ({ icon: 'clock', title: `Pedido ${order.id} aberto há mais de 7 dias`, text: 'Confira o prazo e pesquise o pedido em Vendas.', badge: 'Conferir', cls: 'badge--orange', to: '/vendas' })),
  ...summary.value.pendingOrders.map(order => ({ icon: 'bag', title: `Pedido ${order.id} sem registro de impressão`, text: 'Confira o pedido em Vendas; ajuste o período se necessário.', badge: 'Conferir', cls: 'badge--orange', to: '/vendas' })),
  ...summary.value.integrationErrors.map(integration => ({ icon: 'alert', title: `${integration.name} com falha`, text: 'Revise a conexão e tente sincronizar novamente.', badge: 'Integração', cls: 'badge--red', to: '/marketplaces' }))
])
const onboardingSteps = computed(() => [
  { key: 'company', title: 'Configure sua empresa', text: 'Revise os dados usados nos cálculos e documentos.', done: summary.value.onboarding.companyConfigured, to: '/configuracoes/empresa', action: 'Configurar empresa', icon: 'building' },
  { key: 'product', title: 'Cadastre seu primeiro produto', text: 'Defina custo, margem e dados de impressão.', done: summary.value.onboarding.productCount > 0, to: '/produtos/novo', action: 'Cadastrar produto', icon: 'box' },
  { key: 'printer', title: 'Defina como vai produzir', text: summary.value.onboarding.printerMode === 'manual' ? 'Operação manual selecionada.' : 'Cadastre uma impressora ou continue com operação manual.', done: summary.value.printerCount > 0 || summary.value.onboarding.printerMode === 'manual', to: '/impressoras/nova', action: 'Cadastrar impressora', icon: 'printer' }
])
const onboardingCompleted = computed(() => onboardingSteps.value.filter(step => step.done).length)
const onboardingDone = computed(() => onboardingCompleted.value === onboardingSteps.value.length)
const chooseManualOperation = async () => {
  if (savingOnboardingMode.value) return
  savingOnboardingMode.value = true
  try {
    await setOnboardingPrinterMode('manual')
    summary.value.onboarding.printerMode = 'manual'
    notify('Operação manual selecionada. Você pode cadastrar uma impressora quando quiser.')
  } catch (error: any) {
    notify(error?.data?.error || error?.message || 'Não foi possível salvar sua escolha.')
  } finally { savingOnboardingMode.value = false }
}
const percent = (value: number) => `${value.toFixed(1).replace('.', ',')}%`
const printerCondition = (printer: DashboardSummary['queuePrinters'][number]) => {
  const status = `${printer.status || ''} ${printer.agentStatus || ''}`
  if (/manuten[cç]/i.test(status)) return 'Em manutenção'
  if (/offline|desconect/i.test(status)) return 'Offline'
  return printer.activeJob ? 'Trabalho ativo registrado' : 'Sem trabalho ativo registrado'
}

const loadSummary = async (background = false) => {
  if (background && (pending.value || refreshing.value)) return
  const requestId = ++summaryRequest
  const period = { year: selectedPeriod.value.year, months: [...selectedPeriod.value.months] }
  if (background) refreshing.value = true
  else { pending.value = true; refreshing.value = false }
  loadError.value = ''
  try {
    const next = await loadDashboardSummary(period)
    if (requestId !== summaryRequest) return
    if (next.period?.year !== period.year || next.period?.month !== period.months[0] || !Array.isArray(next.period?.months) || next.period.months.length !== period.months.length || next.period.months.some((month, index) => month !== period.months[index])) throw new Error('O período recebido não corresponde à consulta. Tente novamente.')
    summary.value = next
    hasSummary.value = true
    lastUpdated.value = new Date()
  } catch (error: any) {
    if (requestId === summaryRequest) loadError.value = error?.data?.error || error?.message || 'Não foi possível carregar o Dashboard.'
  } finally {
    if (requestId === summaryRequest) { pending.value = false; refreshing.value = false }
  }
}
const applyPeriod = () => {
  if (!validPeriod.value) return
  selectedPeriod.value = { year: periodForm.year, months: [...new Set(periodForm.months)].sort((a, b) => a - b) }
  closePeriodPicker()
  void loadSummary()
}
const openPeriodPicker = () => {
  periodForm.year = selectedPeriod.value.year
  periodForm.months = [...selectedPeriod.value.months]
  periodDialog.value?.showModal()
}
const restorePeriodFocus = () => periodButton.value?.focus()
const closePeriodPicker = () => {
  periodDialog.value?.close()
  restorePeriodFocus()
}
let refreshTimer: ReturnType<typeof setInterval> | undefined
const refreshWhenVisible = () => { if (document.visibilityState === 'visible') void loadSummary(true) }
onMounted(() => {
  void loadSummary()
  refreshTimer = setInterval(refreshWhenVisible, 60_000)
  document.addEventListener('visibilitychange', refreshWhenVisible)
})
onBeforeUnmount(() => { summaryRequest += 1; if (refreshTimer) clearInterval(refreshTimer); document.removeEventListener('visibilitychange', refreshWhenVisible) })
</script>

<template>
  <div class="dashboard-page">
    <PageHeader title="Dashboard" subtitle="Vendas, custos e produção da sua empresa." />
    <div v-if="pending" class="page-loading-hint" role="status">Carregando {{ periodLabel }}...</div>
    <div v-else-if="loadError" class="dashboard-error" role="alert"><p>{{ loadError }} <template v-if="hasSummary">Os dados exibidos são da última consulta concluída.</template></p><button class="btn" type="button" @click="loadSummary()">Tentar novamente</button></div>
    <p v-if="lastUpdated" class="dashboard-refresh-note" role="status">{{ refreshing ? 'Atualizando dados…' : `Dados consultados às ${lastUpdated.toLocaleTimeString('pt-BR')}` }}. A situação física das impressoras deve ser conferida na tela de impressoras.</p>

    <section v-if="hasSummary && !onboardingDone" class="onboarding" aria-labelledby="onboarding-title">
      <div class="onboarding__head"><div><span class="onboarding__eyebrow">PRIMEIROS PASSOS</span><h2 id="onboarding-title">Prepare seu espaço de trabalho</h2><p>Conclua estas etapas para começar com dados e produção organizados.</p></div><strong>{{ onboardingCompleted }}/{{ onboardingSteps.length }}</strong></div>
      <div class="onboarding__progress" role="progressbar" :aria-valuenow="onboardingCompleted" :aria-valuemax="onboardingSteps.length"><span :style="{ width: `${onboardingCompleted / onboardingSteps.length * 100}%` }" /></div>
      <div class="onboarding__steps">
        <article v-for="step in onboardingSteps" :key="step.key" class="onboarding-step" :class="{ 'onboarding-step--done': step.done }">
          <span class="onboarding-step__icon"><UiIcon :name="step.done ? 'check' : step.icon" :size="18" /></span>
          <div><strong>{{ step.title }}</strong><small>{{ step.text }}</small></div>
          <span v-if="step.done" class="badge badge--green">Concluído</span>
          <div v-else class="onboarding-step__actions"><NuxtLink class="btn" :to="step.to">{{ step.action }}</NuxtLink><button v-if="step.key === 'printer'" class="btn btn--ghost" type="button" :disabled="savingOnboardingMode" @click="chooseManualOperation">{{ savingOnboardingMode ? 'Salvando...' : 'Usar modo manual' }}</button></div>
        </article>
      </div>
    </section>

    <div class="dashboard-period-action">
      <span id="dashboard-selected-period" class="dashboard-period-action__summary" aria-live="polite">{{ periodLabel }}</span>
      <button ref="periodButton" class="btn btn--primary" type="button" aria-haspopup="dialog" aria-controls="dashboard-period-dialog" aria-describedby="dashboard-selected-period" @click="openPeriodPicker">Selecionar</button>
    </div>
    <dialog id="dashboard-period-dialog" ref="periodDialog" class="dashboard-period-dialog" aria-labelledby="dashboard-period-title" aria-describedby="dashboard-period-help" @cancel.prevent="closePeriodPicker" @close="restorePeriodFocus">
      <form @submit.prevent="applyPeriod">
        <h2 id="dashboard-period-title">Selecionar período</h2>
        <p id="dashboard-period-help">Escolha um ou mais meses do mesmo ano. Os gráficos continuam mostrando os 12 meses desse ano.</p>
        <label class="dashboard-period-dialog__year" for="dashboard-year">Ano<input id="dashboard-year" v-model.number="periodForm.year" type="number" min="1" max="9998" step="1" required autofocus /></label>
        <fieldset class="dashboard-period-dialog__months"><legend>Meses</legend><label v-for="(month, index) in monthNames" :key="month"><input v-model="periodForm.months" type="checkbox" :value="index + 1" />{{ month }}</label></fieldset>
        <p v-if="!periodForm.months.length" class="dashboard-period-dialog__validation" role="status">Selecione pelo menos um mês.</p>
        <div class="dashboard-period-dialog__actions"><button class="btn" type="button" @click="closePeriodPicker">Cancelar</button><button class="btn btn--primary" type="submit" :disabled="!validPeriod">Salvar</button></div>
      </form>
    </dialog>

    <div v-if="showFinancials" class="metrics-grid metrics-grid--5">
      <MetricCard label="Faturamento do período" :value="formatCurrency(totals.revenue)" icon="trend" :note="periodLabel" color="blue" :points="monthlyRevenue" />
      <MetricCard label="Custos e despesas do período" :value="formatCurrency(totals.expenseTotal)" icon="receipt" :note="`${periodLabel} · inclui custos atuais estimados`" color="red" negative :points="summary.monthlyExpenseTotal" :show-sparkline="Array.isArray(summary.monthlyExpenseTotal)" />
      <MetricCard label="Lucro das vendas" :value="formatCurrency(totals.profit)" icon="money" :note="`${periodLabel} · sem despesas manuais`" :change="`Margem ${percent(totals.margin)}`" color="green" :points="summary.monthlyProfit" :show-sparkline="Array.isArray(summary.monthlyProfit)" />
      <MetricCard label="Pedidos do período" :value="formatNumber(totals.orderCount)" icon="bag" :note="periodLabel" color="purple" :points="summary.monthlyOrderCount" :show-sparkline="Array.isArray(summary.monthlyOrderCount)" />
      <MetricCard label="Ticket Médio" :value="formatCurrency(totals.ticket)" icon="tag" :note="periodLabel" color="orange" :points="summary.monthlyTicket" :show-sparkline="Array.isArray(summary.monthlyTicket)" />
    </div>

    <div v-if="hasSummary" class="operational-board">
      <PanelCard title="Resumo operacional" subtitle="Registros da empresa na última consulta, independentemente dos meses selecionados.">
        <div class="operational-summary">
          <NuxtLink class="operational-summary__item" to="/impressoras"><span class="operational-summary__icon operational-summary__icon--blue"><UiIcon name="bag" :size="18" /></span><div><strong>{{ summary.jobCounts.active + summary.jobCounts.queued }}</strong><small>Trabalhos ativos ou na fila</small></div></NuxtLink>
          <NuxtLink class="operational-summary__item" to="/impressoras"><span class="operational-summary__icon operational-summary__icon--green"><UiIcon name="printer" :size="18" /></span><div><strong>{{ summary.jobCounts.occupiedPrinters }}/{{ summary.printerCount }}</strong><small>Impressoras ocupadas</small></div></NuxtLink>
          <NuxtLink class="operational-summary__item" to="/estoque?secao=filamentos"><span class="operational-summary__icon operational-summary__icon--orange"><UiIcon name="spool" :size="18" /></span><div><strong>{{ summary.lowStockItems.length }}</strong><small>Filamentos no mínimo</small></div></NuxtLink>
          <NuxtLink class="operational-summary__item" to="/notificacoes"><span class="operational-summary__icon operational-summary__icon--red"><UiIcon name="bell" :size="18" /></span><div><strong>{{ unreadCount }}</strong><small>Não lidas entre as 25 recentes</small></div></NuxtLink>
        </div>
        <div class="stage-list" aria-label="Etapas de pedidos de todo o histórico">
          <small>Etapas dos pedidos · todo o histórico</small>
          <div v-for="stage in orderStageSummary" :key="stage.label" class="stage-row"><span class="stage-row__dot" :style="{ background: stage.color }"/><span>{{ stage.label }}</span><strong>{{ stage.count }}</strong></div>
        </div>
      </PanelCard>
      <PanelCard title="Fila por impressora" subtitle="Até cinco equipamentos · dados da última consulta.">
        <div v-if="!operationalPrinters.length" class="empty-state empty-state--compact"><div><div class="empty-state__icon"><UiIcon name="printer" /></div><h3>Nenhuma impressora cadastrada</h3><NuxtLink class="btn btn--primary" to="/impressoras/nova">Cadastrar impressora</NuxtLink></div></div>
        <div v-else class="printer-queue-list">
          <NuxtLink v-for="printer in operationalPrinters.slice(0, 5)" :key="printer.id || printer.code" class="printer-queue-row" to="/impressoras">
            <span class="printer-queue-row__icon"><UiIcon name="printer" :size="17" /></span><div class="printer-queue-row__body"><div><strong>{{ printer.name }}</strong><small>{{ printerCondition(printer) }}</small><small v-if="printer.activeJob">{{ printer.activeJob.title || printer.activeJob.productName || 'Trabalho ativo' }} · {{ printer.progress == null ? 'progresso indisponível' : `${printer.progress}%` }}</small><small>{{ printer.queued }} aguardando</small></div><div v-if="printer.activeJob && printer.progress != null" class="progress"><span :style="{ width: `${Math.min(100, Math.max(0, printer.progress))}%` }"/></div></div>
          </NuxtLink>
        </div>
      </PanelCard>
      <PanelCard title="Pontos para conferir" subtitle="Até três pedidos por tipo e cinco filamentos; confira cada situação.">
        <div v-if="!operationalAlerts.length && !lowStockItems.length" class="empty-state empty-state--compact"><div><div class="empty-state__icon"><UiIcon name="check" /></div><h3>Nenhum ponto identificado</h3><p>Resultado limitado às verificações deste painel.</p></div></div>
        <div v-else class="alerts-list">
          <NuxtLink v-for="alert in operationalAlerts" :key="alert.title" class="alert-row" :to="alert.to"><span class="alert-row__icon"><UiIcon :name="alert.icon" :size="17" /></span><div><strong>{{ alert.title }}</strong><small>{{ alert.text }}</small></div><span class="badge" :class="alert.cls">{{ alert.badge }}</span></NuxtLink>
          <NuxtLink v-for="filament in lowStockItems" :key="filament.id || filament.name" class="alert-row" to="/estoque?secao=filamentos"><span class="alert-row__icon"><UiIcon name="spool" :size="17" /></span><div><strong>{{ filament.name }} próximo do fim</strong><small>Restam {{ formatNumber(filament.remaining) }} g · mínimo {{ formatNumber(filament.minStock) }} g</small></div><span class="badge badge--orange">Repor</span></NuxtLink>
        </div>
      </PanelCard>
    </div>

    <div v-if="showFinancials" class="dashboard-grid">
      <PanelCard title="Faturamento Mensal" :subtitle="`Janeiro a dezembro de ${selectedPeriod.year} · valores em milhares`"><LineChart :values="monthlyRevenue" :labels="revenueLabels" /></PanelCard>
      <PanelCard title="Receita x Despesas manuais" :subtitle="`Janeiro a dezembro de ${selectedPeriod.year} · valores em milhares`"><LineChart :values="monthlyRevenue" :second="monthlyExpenses" :labels="revenueLabels" /></PanelCard>
      <PanelCard title="Despesas por Categoria" :subtitle="periodLabel"><DonutChart :segments="expenseSegments" :total="formatCurrency(totals.manualExpenses)" /></PanelCard>
    </div>

    <div v-if="hasSummary" class="dashboard-grid dashboard-grid--bottom">
      <PanelCard v-if="showFinancials" title="Produtos mais Lucrativos" :subtitle="`${periodLabel} · margem atual do cadastro`">
        <div class="table-scroll"><table class="data-table"><thead><tr><th>Produto</th><th>Vendas</th><th>Lucro</th><th>Margem</th></tr></thead><tbody><tr v-if="!productPerformance.length"><td colspan="4"><div class="empty-state"><div><div class="empty-state__icon"><UiIcon name="box"/></div><h3>Nenhum produto no período</h3><p>Selecione outros meses para consultar o desempenho.</p></div></div></td></tr><tr v-for="p in productPerformance" :key="p.id || p.sku"><td><div class="table-product"><ProductThumb :type="p.thumb" :size="28"/><strong>{{ p.name }}</strong></div></td><td>{{ p.sales }}</td><td class="money-positive">{{ formatCurrency(p.orderProfit) }}</td><td><span class="badge badge--green">{{ percent(p.margin || 0) }}</span></td></tr></tbody></table></div>
      </PanelCard>
      <PanelCard title="Metas" subtitle="Acompanhamento das metas cadastradas.">
        <template #actions><NuxtLink class="btn btn--ghost" to="/metas">Ver metas</NuxtLink></template>
        <div class="alerts-list">
          <div v-if="!alerts.length" class="empty-state"><div><div class="empty-state__icon"><UiIcon name="target"/></div><h3>Nenhuma meta com objetivo definido</h3><p>Cadastre uma meta para acompanhar seu progresso.</p></div></div>
          <div v-for="alert in alerts" :key="alert.title" class="alert-row"><span class="alert-row__icon"><UiIcon :name="alert.icon" :size="17"/></span><div><strong>{{ alert.title }}</strong><small>{{ alert.text }}</small></div><span class="badge" :class="alert.cls">{{ alert.badge }}</span><UiIcon name="chevron" :size="15"/></div>
        </div>
      </PanelCard>
    </div>
  </div>
</template>

<style scoped>
.dashboard-refresh-note { margin: 0 0 12px; color: var(--muted); font-size: 12px; }
.dashboard-period-action { display: flex; align-items: center; justify-content: flex-end; gap: 12px; margin-bottom: 12px; }.dashboard-period-action__summary { max-width: 520px; min-width: 0; color: var(--muted); font-size: 12px; line-height: 1.5; text-align: right; overflow-wrap: anywhere; }.dashboard-period-action .btn { flex: 0 0 auto; min-height: 44px; }
.dashboard-period-dialog { width: min(480px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); margin: auto; padding: 24px; overflow: auto; border: 1px solid var(--line); border-radius: 14px; color: var(--text); background: var(--surface); box-shadow: 0 16px 48px rgba(0,0,0,.18); }.dashboard-period-dialog::backdrop { background: rgba(15,23,42,.45); }.dashboard-period-dialog h2 { margin: 0; font-size: 20px; }.dashboard-period-dialog p { color: var(--muted); font-size: 12px; line-height: 1.6; }
.dashboard-period-dialog__year { display: grid; gap: 6px; width: 120px; margin: 20px 0; font-size: 12px; font-weight: 600; }.dashboard-period-dialog__year input { width: 100%; min-height: 44px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; color: inherit; background: var(--surface); font: inherit; }
.dashboard-period-dialog__months { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px 12px; margin: 0; padding: 0; border: 0; }.dashboard-period-dialog__months legend { margin-bottom: 8px; font-size: 12px; font-weight: 600; }.dashboard-period-dialog__months label { display: flex; align-items: center; gap: 8px; min-height: 44px; font-size: 12px; cursor: pointer; }.dashboard-period-dialog__months input { width: 16px; height: 16px; margin: 0; accent-color: var(--blue); }.dashboard-period-dialog__actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 12px; margin-top: 24px; }.dashboard-period-dialog__actions .btn { min-height: 44px; }.dashboard-period-dialog input:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
.dashboard-error { margin-bottom: 20px; padding: 16px; border: 1px solid var(--red); border-radius: 12px; color: var(--red); background: var(--surface); }.dashboard-error p { margin: 0 0 12px; overflow-wrap: anywhere; }
@media (max-width: 700px) { .dashboard-period-action { align-items: flex-end; }.dashboard-period-action__summary { flex: 1; }.dashboard-period-dialog { padding: 20px; }.dashboard-period-dialog__months { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.onboarding { margin-bottom: 20px; border: 1px solid #cfe0ff; border-radius: 14px; background: linear-gradient(135deg,#f8fbff,#fff); padding: 20px; box-shadow: 0 8px 26px rgba(23,104,242,.06); }
.onboarding__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 18px; }.onboarding__head h2 { margin: 4px 0; font-size: 20px; }.onboarding__head p { margin: 0; color: var(--muted); font-size: 12px; }.onboarding__head > strong { color: var(--blue); font-size: 18px; }.onboarding__eyebrow { color: var(--blue); font-size: 10px; font-weight: 800; letter-spacing: .1em; }
.onboarding__progress { overflow: hidden; height: 6px; margin: 16px 0; border-radius: 999px; background: #e8eef8; }.onboarding__progress span { display: block; height: 100%; border-radius: inherit; background: var(--blue); transition: width .25s ease; }
.onboarding__steps { display: grid; gap: 8px; }.onboarding-step { display: grid; grid-template-columns: 36px minmax(0,1fr) auto; align-items: center; gap: 12px; padding: 11px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); }.onboarding-step__icon { display: grid; width: 36px; height: 36px; place-items: center; border-radius: 9px; color: var(--blue); background: var(--blue-soft); }.onboarding-step--done .onboarding-step__icon { color: var(--green); background: #e6f8ef; }.onboarding-step strong,.onboarding-step small { display: block; }.onboarding-step strong { font-size: 12px; }.onboarding-step small { margin-top: 3px; color: var(--muted); font-size: 11px; }.onboarding-step__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 7px; }
.operational-board { display: grid; grid-template-columns: 1.1fr 1fr 1fr; gap: 16px; margin-bottom: 20px; }
.operational-board > :deep(.panel) { min-height: 254px; }
.operational-summary { display: grid; grid-template-columns: 1fr; gap: 0; }
.operational-summary__item { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 9px 0; border-bottom: 1px solid var(--line); color: inherit; text-decoration: none; }
.operational-summary__item > div { display: flex; flex: 1; flex-direction: row-reverse; justify-content: space-between; align-items: center; gap: 12px; }
.operational-summary__item:hover { color: var(--blue); }
.operational-summary__item strong { display: block; font-size: 15px; }
.operational-summary__item small { display: block; color: var(--muted); font-size: 12px; }
.operational-summary__icon, .printer-queue-row__icon { display: grid; place-items: center; width: 30px; height: 30px; flex: 0 0 auto; border-radius: 8px; }
.operational-summary__icon--blue { color: var(--blue); background: var(--blue-soft); }.operational-summary__icon--green { color: var(--green); background: #e6f8ef; }.operational-summary__icon--orange { color: var(--orange); background: #fff2e5; }
.operational-summary__icon--red { color: var(--red); background: #fff0f0; }
.stage-list { display: grid; gap: 2px; margin-top: 14px; }.stage-row { display: grid; grid-template-columns: 10px 1fr auto; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid #edf1f6; font-size: 10px; }.stage-row__dot { width: 7px; height: 7px; border-radius: 50%; }.stage-row strong { font-size: 11px; }
.printer-queue-list { display: grid; gap: 5px; }.printer-queue-row { display: flex; gap: 8px; padding: 7px 0; border-bottom: 1px solid #edf1f6; color: inherit; text-decoration: none; }.printer-queue-row__icon { color: var(--blue); background: var(--blue-soft); }.printer-queue-row__body { flex: 1; min-width: 0; }.printer-queue-row__body > div:first-child { display: flex; justify-content: space-between; gap: 8px; }.printer-queue-row strong, .printer-queue-row small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }.printer-queue-row small { margin-top: 2px; color: var(--muted); font-size: 8px; }.printer-queue-row .progress { margin-top: 6px; height: 5px; }.empty-state--compact { min-height: 185px; }.alert-row { color: inherit; text-decoration: none; }
@media (max-width: 1150px) { .operational-board { grid-template-columns: 1fr 1fr; }.operational-board > :last-child { grid-column: span 2; } }
.stage-row { font-size: 12px; }
.stage-row strong { font-size: 12px; font-variant-numeric: tabular-nums; }
.printer-queue-row strong { font-size: 12px; }
.printer-queue-row small { font-size: 11px; }
.printer-queue-row__body > div:first-child { flex-direction: column; gap: 0; }
.alert-row strong { font-size: 12px; }
.alert-row small { font-size: 11px; line-height: 1.5; }
@media (max-width: 700px) { .operational-board { grid-template-columns: 1fr; }.operational-board > :last-child { grid-column: auto; }.operational-summary { grid-template-columns: 1fr; } }
@media (max-width: 700px) { .onboarding { padding: 16px; }.onboarding-step { grid-template-columns: 36px minmax(0,1fr); }.onboarding-step > .badge,.onboarding-step__actions { grid-column: 2; justify-self: start; }.onboarding-step__actions { justify-content: flex-start; }.onboarding-step__actions .btn { min-height: 38px; } }
</style>

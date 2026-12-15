<script setup lang="ts">
type ReportSection = 'financeiro' | 'produtos' | 'estoque' | 'historico'
type ReportFilters = {
  periodStart: string
  periodEnd: string
  grouping: 'day' | 'week' | 'month'
  marketplace: string
  product: string
  category: string
  channel: 'Todos' | 'direct' | 'marketplace'
}

const { exportFinancialReport, loadReportSummary } = useAppData()
const { notify } = useUi()
const subscription = useSubscriptionAccess()
const auth = useAuth()
const exportLocked = computed(() => subscription.isFree.value && subscription.access.value?.features.advancedReports === false)
const route = useRoute()
const today = new Date()
const filters = reactive<ReportFilters>({
  periodStart: `${today.getFullYear()}-01-01`,
  periodEnd: today.toISOString().slice(0, 10),
  grouping: 'month',
  marketplace: 'Todos',
  product: 'Todos',
  category: 'Todos',
  channel: 'Todos'
})
const exportFormat = ref<'csv' | 'xlsx'>('xlsx')
const exporting = ref(false)
const report = ref(emptyReportSummary())
const reportLoading = ref(false)
const reportContextLoading = ref(true)
const reportError = ref('')
const reportPage = ref(0)
const reportPageSize = ref(50)
const detailReady = ref(false)
const inventoryFilters = ref({ resource: '', type: '', search: '' })
const historyFilters = ref({ resource: '', search: '' })
let reportTimer: ReturnType<typeof setTimeout> | null = null
let reportRequest = 0
const sections: Array<{ key: ReportSection; label: string; description: string; icon: string }> = [
  { key: 'financeiro', label: 'Resultado financeiro', description: 'Receitas, despesas e margem', icon: 'wallet' },
  { key: 'produtos', label: 'Produtos e vendas', description: 'Desempenho comercial', icon: 'box' },
  { key: 'estoque', label: 'Movimentações de estoque', description: 'Entradas, saídas e saldos', icon: 'history' },
  { key: 'historico', label: 'Registro de custos e preços', description: 'Alterações cadastrais auditáveis', icon: 'receipt' }
]
const reportSection = computed<ReportSection>(() => {
  const section = String(route.query.secao || 'financeiro')
  return sections.some(item => item.key === section) ? section as ReportSection : 'financeiro'
})
const currentSection = computed(() => sections.find(item => item.key === reportSection.value) || sections[0])
const sectionRenderKey = computed(() => `${reportSection.value}:${filters.periodStart}:${filters.periodEnd}`)
const periodSummary = computed(() => `${filters.periodStart.split('-').reverse().join('/')} a ${filters.periodEnd.split('-').reverse().join('/')}`)
const showCommercialFilters = computed(() => ['financeiro', 'produtos'].includes(reportSection.value))
const marketplaceOptions = computed(() => ['Todos', ...report.value.options.marketplaces])
const productOptions = computed(() => ['Todos', ...report.value.options.products])
const categoryOptions = computed(() => ['Todos', ...report.value.options.categories])
const invalidPeriod = computed(() => !filters.periodStart || !filters.periodEnd || filters.periodStart > filters.periodEnd)

const loadReport = async (requestId = ++reportRequest) => {
  if (invalidPeriod.value || !['financeiro', 'produtos'].includes(reportSection.value)) {
    report.value = emptyReportSummary()
    reportLoading.value = false
    reportContextLoading.value = false
    return
  }
  reportLoading.value = true
  reportError.value = ''
  try {
    const next = await loadReportSummary({
      from: filters.periodStart, to: filters.periodEnd, grouping: filters.grouping, section: reportSection.value,
      marketplace: filters.marketplace === 'Todos' ? '' : filters.marketplace,
      product: filters.product === 'Todos' ? '' : filters.product,
      category: filters.category === 'Todos' ? '' : filters.category,
      channel: filters.channel === 'Todos' ? '' : filters.channel,
      limit: reportPageSize.value, offset: reportPage.value * reportPageSize.value
    })
    if (requestId === reportRequest) report.value = next
  } catch (error: any) {
    if (requestId === reportRequest) reportError.value = error?.data?.error || error?.message || 'Não foi possível carregar o relatório.'
  } finally {
    if (requestId === reportRequest) {
      reportLoading.value = false
      reportContextLoading.value = false
    }
  }
}
const scheduleReport = () => {
  const requestId = ++reportRequest
  if (reportTimer) clearTimeout(reportTimer)
  reportTimer = setTimeout(() => void loadReport(requestId), 180)
}
watch(() => [reportSection.value, filters.periodStart, filters.periodEnd, filters.grouping, filters.marketplace, filters.product, filters.category, filters.channel], () => {
  detailReady.value = false
  reportError.value = ''
  reportLoading.value = showCommercialFilters.value && !invalidPeriod.value
  reportContextLoading.value = true
  reportPage.value = 0
  scheduleReport()
})
watch([reportPage, reportPageSize], scheduleReport)
onMounted(() => { void loadReport(); void subscription.load() })
onBeforeUnmount(() => { if (reportTimer) clearTimeout(reportTimer); reportRequest += 1 })

const retryReport = () => {
  reportContextLoading.value = true
  void loadReport()
}

const clearContextFilters = () => {
  filters.marketplace = 'Todos'
  filters.product = 'Todos'
  filters.category = 'Todos'
  filters.channel = 'Todos'
}

const exportReport = async () => {
  if (invalidPeriod.value || exporting.value) return notify('Informe um período válido para exportar.')
  exporting.value = true
  try {
    const content = await exportFinancialReport({
      from: filters.periodStart,
      to: filters.periodEnd,
      marketplace: filters.marketplace === 'Todos' ? '' : filters.marketplace,
      product: filters.product === 'Todos' ? '' : filters.product,
      category: filters.category === 'Todos' ? '' : filters.category,
      channel: filters.channel === 'Todos' ? '' : filters.channel,
      section: reportSection.value,
      format: exportFormat.value,
      ...(reportSection.value === 'estoque' ? { inventoryResource: inventoryFilters.value.resource, inventoryType: inventoryFilters.value.type, inventorySearch: inventoryFilters.value.search } : {}),
      ...(reportSection.value === 'historico' ? { historyResource: historyFilters.value.resource, historySearch: historyFilters.value.search } : {})
    })
    const url = URL.createObjectURL(content)
    const link = document.createElement('a')
    link.href = url
    link.download = `filamind-${reportSection.value}-${filters.periodStart}-${filters.periodEnd}.${exportFormat.value}`
    link.click()
    URL.revokeObjectURL(url)
    notify(`${currentSection.value.label} exportado com sucesso.`)
  } catch (error: any) {
    notify(error?.data?.error || error?.message || 'Não foi possível exportar o relatório.')
  } finally {
    exporting.value = false
  }
}
</script>

<template>
  <div class="reports-page">
    <PageHeader title="Relatórios" subtitle="Analise os resultados da operação e exporte os dados do período." icon="chart" />

    <nav class="report-sections" aria-label="Seções dos relatórios">
      <NuxtLink v-for="item in sections" :key="item.key" class="report-section-link" :class="{ 'report-section-link--active': reportSection === item.key }" :to="{ path: '/relatorios', query: { secao: item.key } }" :aria-current="reportSection === item.key ? 'page' : undefined">
        <span class="report-section-link__icon"><UiIcon :name="item.icon" :size="19" /></span>
        <span class="report-section-link__text"><strong>{{ item.label }}</strong><small>{{ item.description }}</small></span>
      </NuxtLink>
    </nav>

    <div class="report-toolbar">
      <div class="report-toolbar__context">
        <span>RELATÓRIO SELECIONADO</span>
        <strong>{{ currentSection.label }}</strong>
        <small>{{ periodSummary }}</small>
      </div>
      <div class="report-export">
        <template v-if="exportLocked">
          <NuxtLink v-if="auth.user.value?.role === 'owner'" class="btn btn--primary" :to="subscription.upgradePath">Exportação no PRO</NuxtLink>
          <span v-else>Exportação no PRO. Peça ao responsável pela empresa para verificar o plano.</span>
        </template>
        <template v-else>
        <label class="report-export__format"><span>Formato</span><select v-model="exportFormat" class="report-export-format" aria-label="Formato da exportação"><option value="xlsx">XLSX</option><option value="csv">CSV</option></select></label>
        <button class="btn btn--primary" :disabled="exporting || invalidPeriod || reportLoading || (showCommercialFilters && Boolean(reportError)) || (!showCommercialFilters && !detailReady)" @click="exportReport">
          <UiIcon name="download" :size="17" />{{ exporting ? 'Gerando arquivo...' : 'Exportar relatório' }}
        </button>
        </template>
      </div>
    </div>

    <section class="report-context" aria-label="Filtros do relatório">
      <div class="report-context__heading">
        <div>
          <small>CONSULTA</small>
          <h2>Período e filtros</h2>
          <p>Defina quais registros entram em {{ currentSection.label.toLowerCase() }}.</p>
        </div>
        <button v-if="showCommercialFilters" class="btn btn--small" type="button" @click="clearContextFilters">
          <UiIcon name="close" :size="15" />Limpar filtros
        </button>
      </div>

      <div class="report-filters" :class="{ 'report-filters--compact': !showCommercialFilters }">
        <label class="field"><span>Início</span><UiDateInput v-model="filters.periodStart" aria-label="Início do período" /></label>
        <label class="field"><span>Fim</span><UiDateInput v-model="filters.periodEnd" aria-label="Fim do período" /></label>
        <label v-if="reportSection === 'financeiro'" class="field"><span>Agrupamento</span><select v-model="filters.grouping"><option value="month">Mensal</option><option value="week">Semanal</option><option value="day">Diário</option></select></label>
        <label v-if="showCommercialFilters" class="field"><span>Canal de venda</span><select v-model="filters.channel"><option value="Todos">Todos</option><option value="direct">Venda direta</option><option value="marketplace">Marketplace</option></select></label>
        <label v-if="showCommercialFilters" class="field"><span>Marketplace</span><select v-model="filters.marketplace"><option v-for="item in marketplaceOptions" :key="item">{{ item }}</option></select></label>
        <label v-if="showCommercialFilters" class="field"><span>Produto</span><select v-model="filters.product"><option v-for="item in productOptions" :key="item">{{ item }}</option></select></label>
        <label v-if="reportSection === 'financeiro'" class="field"><span>Categoria de despesa</span><select v-model="filters.category"><option v-for="item in categoryOptions" :key="item">{{ item }}</option></select></label>
      </div>
      <p v-if="invalidPeriod" class="report-period-error"><UiIcon name="info" :size="15" />A data inicial não pode ser posterior à data final.</p>
      <p v-else-if="!showCommercialFilters" class="report-filter-note">A exportação usa os filtros aplicados. Para incluir uma nova busca, pressione Buscar nesta seção.</p>
      <p v-if="showCommercialFilters" class="report-filter-note">Filtros comerciais afetam as vendas; as despesas gerais são filtradas apenas por período e categoria, não atribuídas ao produto ou canal.</p>
    </section>

    <div v-if="invalidPeriod" class="report-blocked-state">Corrija o período para carregar este relatório.</div>
    <div v-else-if="reportError && showCommercialFilters" class="report-blocked-state report-blocked-state--error"><span>{{ reportError }}</span><button class="btn btn--small" type="button" @click="retryReport">Tentar novamente</button></div>
    <div v-else-if="reportLoading && reportContextLoading && showCommercialFilters" class="report-blocked-state" role="status">Atualizando dados do relatório...</div>
    <RelatoriosRelatorioFinanceiro v-else-if="reportSection === 'financeiro'" :key="sectionRenderKey" v-model:filters="filters" :report="report" :loading="reportLoading" />
    <RelatoriosRelatorioProdutos v-else-if="reportSection === 'produtos'" :key="sectionRenderKey" :report="report" :loading="reportLoading" :page="reportPage" :page-size="reportPageSize" @update:page="reportPage = $event" @update:page-size="reportPageSize = $event" />
    <RelatoriosRelatorioEstoque v-else-if="reportSection === 'estoque'" :key="sectionRenderKey" :period-start="filters.periodStart" :period-end="filters.periodEnd" @filters="inventoryFilters = $event" @ready="detailReady = $event" />
    <RelatoriosRelatorioHistorico v-else :key="sectionRenderKey" :period-start="filters.periodStart" :period-end="filters.periodEnd" @filters="historyFilters = $event" @ready="detailReady = $event" />
  </div>
</template>

<style scoped>
.reports-page { display: grid; gap: 16px; width: 100%; min-width: 0; }
.report-sections { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.report-section-link { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 13px; border: 1px solid var(--line); border-radius: var(--radius); background: #fff; color: var(--text); text-decoration: none; transition: border-color .18s, background .18s; }
.report-section-link:hover { border-color: var(--blue); background: #f8fbff; }
.report-section-link:focus-visible, .report-export-format:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.report-section-link--active { border-color: var(--blue); background: #f3f7ff; box-shadow: inset 0 3px 0 var(--blue); }
.report-section-link__icon { display: grid; place-items: center; flex: 0 0 34px; height: 34px; border-radius: 8px; background: #edf3ff; color: var(--blue); }
.report-section-link__text { display: grid; gap: 3px; min-width: 0; }
.report-section-link__text strong { font-size: 12px; line-height: 1.3; }
.report-section-link__text small { color: var(--muted); font-size: 11px; line-height: 1.3; }
.report-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 18px; border: 1px solid var(--line); border-radius: var(--radius); background: #fff; }
.report-toolbar__context { display: grid; gap: 2px; min-width: 0; }
.report-toolbar__context span { color: var(--blue); font-size: 10px; font-weight: 800; letter-spacing: .06em; }
.report-toolbar__context strong { color: var(--text); font-size: 16px; }
.report-toolbar__context small { color: var(--muted); font-size: 12px; }
.report-export { display: flex; align-items: end; gap: 8px; }
.report-export__format { display: grid; gap: 4px; color: var(--muted); font-size: 11px; }
.report-export-format { min-width: 86px; min-height: 38px; border: 1px solid var(--line); border-radius: 8px; padding: 0 9px; background: #fff; color: var(--text); }
.report-export .btn { min-height: 38px; white-space: nowrap; }
.report-context { padding: 17px 18px; border: 1px solid var(--line); border-radius: var(--radius); background: #fff; }
.report-context__heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 14px; }
.report-context__heading small { color: var(--blue); font-size: 10px; font-weight: 800; letter-spacing: .06em; }
.report-context__heading h2 { margin: 2px 0 0; color: var(--text); font-size: 17px; }
.report-context__heading p { margin: 4px 0 0; color: var(--muted); font-size: 12px; }
.report-filters { display: grid; grid-template-columns: repeat(7, minmax(118px, 1fr)); gap: 10px; }
.report-filters--compact { grid-template-columns: repeat(2, minmax(180px, 1fr)); }
.report-filter-note, .report-period-error { display: flex; align-items: center; gap: 6px; margin: 11px 0 0; font-size: 11px; line-height: 1.5; }
.report-filter-note { color: var(--muted); }
.report-period-error { color: #b42318; font-weight: 700; }
.report-blocked-state { display: grid; min-height: 180px; place-items: center; border: 1px dashed var(--line); border-radius: var(--radius); background: #fafbfd; color: var(--muted); }
.report-blocked-state--error { align-content: center; gap: 12px; padding: 18px; text-align: center; }
.reports-page :deep(.product-report .mini-line), .reports-page :deep(.inventory-report .mini-line), .reports-page :deep(.financial-report .metric-card:nth-child(2) .mini-line), .reports-page :deep(.financial-report .metric-card:nth-child(5) .mini-line) { display: none; }
@media (max-width: 1180px) { .report-sections { grid-template-columns: repeat(2, minmax(0, 1fr)); } .report-filters { grid-template-columns: repeat(4, minmax(130px, 1fr)); } }
@media (max-width: 780px) { .report-toolbar { align-items: stretch; flex-direction: column; } .report-context { padding: 14px; } .report-context__heading { align-items: stretch; flex-direction: column; } .report-filters, .report-filters--compact { grid-template-columns: 1fr 1fr; } }
@media (max-width: 520px) { .report-sections { grid-template-columns: 1fr 1fr; gap: 8px; } .report-section-link { align-items: flex-start; padding: 10px; } .report-section-link__icon { flex-basis: 28px; height: 28px; } .report-section-link__text small { display: none; } .report-export { width: 100%; } .report-export .btn { flex: 1; justify-content: center; white-space: normal; } .report-filters, .report-filters--compact { grid-template-columns: 1fr; } }
</style>

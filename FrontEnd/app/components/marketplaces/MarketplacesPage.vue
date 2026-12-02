<script setup lang="ts">
const { marketplaces, marketplaceIntegrations, products, deleteItem, updateItem, loadMarketplaceOrdersPage, syncMarketplaceOrder, linkMarketplaceOrderProduct, startMarketplaceOAuth, disconnectMarketplaceIntegration } = useAppData()
const metrics = useBusinessMetrics()
const { notify } = useUi()
const router = useRouter()
const route = useRoute()
const activeSection = computed(() => ['canais', 'conexoes', 'pedidos'].includes(String(route.query.secao)) ? String(route.query.secao) : 'canais')
const pageSubtitle = computed(() => activeSection.value === 'conexoes'
  ? 'Gerencie as contas autorizadas e o estado da sincronização.'
  : activeSection.value === 'pedidos'
    ? 'Revise os pedidos recebidos e vincule-os aos produtos.'
    : 'Gerencie seus canais de venda e estruturas de taxas')
const saleValue = ref(100)
const showComparison = ref(false)
const selectedName = ref('Mercado Livre')
const marketplaceFilter = ref('Todos os canais')
const marketplaceSearch = ref('')
const linkingOrderId = ref('')
const changingMarketplaceId = ref('')
const connectionActionId = ref('')
const orderSyncForm = reactive({ integrationId: '', externalOrderId: '', mode: 'sync' as 'sync' | 'reprocess' })
const selectedProductByOrder = reactive<Record<string, string>>({})
const marketplacePageItems = ref<any[]>([])
const marketplacePage = ref(0)
const marketplacePageSize = ref(25)
const marketplaceTotal = ref(0)
const marketplacePageLoading = ref(false)
const marketplacePageError = ref('')
let marketplaceRequestId = 0
const emptyMarketplace = { name: '', short: '', color: '#1768f2', commission: 0, fixed: 0, financial: 0, ads: 0, others: 0, gross: 0, net: 0, orders: 0, active: false }
const integrationAvailability = [
  { id: 'mercado_livre', name: 'Mercado Livre', status: 'Disponível', badge: 'badge--green', description: 'OAuth oficial e importação de pedidos disponíveis.' },
  { id: 'shopee', name: 'Shopee', status: 'Em breve', badge: 'badge--orange', description: 'Integração automática aguardando avaliação da Shopee.' },
  { id: 'amazon', name: 'Amazon', status: 'Em breve', badge: 'badge--orange', description: 'Canal manual disponível; integração automática ainda não liberada.' }
]
const selected = computed(() => marketplaces.value.find(m=>m.name===selectedName.value) || marketplaces.value[0] || emptyMarketplace)
const marketplaceOptions = computed(() => ['Todos os canais', ...new Set(marketplaces.value.map((marketplace: any) => String(marketplace.name || '').trim()).filter(Boolean))])
const filteredMarketplaces = computed(() => marketplaces.value.filter((marketplace: any) =>
  (marketplaceFilter.value === 'Todos os canais' || marketplace.name === marketplaceFilter.value) &&
  Object.values(marketplace).join(' ').toLowerCase().includes(marketplaceSearch.value.toLowerCase())
))
const clearMarketplaceFilters = () => { marketplaceFilter.value = 'Todos os canais'; marketplaceSearch.value = '' }
const marketplacePlatform = (marketplace: any) => String(marketplace.platform || '').toLowerCase()
const automaticIntegrationPending = (marketplace: any) => ['shopee', 'amazon'].includes(marketplacePlatform(marketplace))
const connectionLabel = (marketplace: any) => automaticIntegrationPending(marketplace)
  ? 'Integração em breve'
  : marketplace.connectionStatus === 'connected' ? 'Conectado' : 'Manual'
const connectionClass = (marketplace: any) => automaticIntegrationPending(marketplace)
  ? 'badge--orange'
  : marketplace.connectionStatus === 'connected' ? 'badge--green' : 'badge--gray'
const feeRate = (marketplace: any) => marketplace.gross > 0 && marketplace.fees !== undefined ? Number(marketplace.fees || 0) / Number(marketplace.gross) * 100 : Number(marketplace.commission || 0) + Number(marketplace.financial || 0) + Number(marketplace.ads || 0) + Number(marketplace.others || 0)
const validSaleValue = computed(() => Number.isFinite(Number(saleValue.value)) && Number(saleValue.value) > 0)
const simulationValue = computed(() => validSaleValue.value ? Number(saleValue.value) : 0)
const configuredFee = (value: unknown) => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0
const calculateFees = (marketplace: any) => ({
  commission: simulationValue.value * (configuredFee(marketplace.commission) / 100),
  fixed: validSaleValue.value ? configuredFee(marketplace.fixed) : 0,
  financial: simulationValue.value * (configuredFee(marketplace.financial) / 100),
  ads: simulationValue.value * (configuredFee(marketplace.ads) / 100),
  others: simulationValue.value * (configuredFee(marketplace.others) / 100)
})
const fees = computed(() => calculateFees(selected.value))
const net = computed(() => simulationValue.value - Object.values(fees.value).reduce((total, value) => total + value, 0))
const netPercent = computed(() => validSaleValue.value ? net.value / simulationValue.value * 100 : 0)
const marketplaceComparison = computed(() => marketplaces.value.map((marketplace: any) => {
  const totalFees = Object.values(calculateFees(marketplace)).reduce((total, value) => total + value, 0)
  return { id: marketplace.id, name: marketplace.name, active: marketplace.active, totalFees, net: simulationValue.value - totalFees }
}))
const marketplaceConnections = computed(() => marketplaceIntegrations.value.filter((integration: any) => ['mercado_livre', 'shopee'].includes(integration.platform)))
const marketplacePlatformName = (integration: any) => ({ mercado_livre: 'Mercado Livre', shopee: 'Shopee' }[integration?.platform] || 'Marketplace')
const editMarketplace = (marketplace: any) => {
  if (!marketplace.id) return
  router.push(`/marketplaces/novo?id=${marketplace.id}`)
}
const removeMarketplace = async (marketplace: any) => {
  if (!marketplace.id || !window.confirm(`Excluir marketplace?\n\n${marketplace.name}\n\nEsta ação não poderá ser desfeita.`)) return
  changingMarketplaceId.value = marketplace.id
  try {
    await deleteItem('marketplaces', marketplace.id)
    notify('Marketplace excluído com sucesso.')
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Não foi possível excluir o marketplace.', 'info')
  } finally {
    changingMarketplaceId.value = ''
  }
}
const toggleMarketplace = async (marketplace: any) => {
  if (!marketplace.id || changingMarketplaceId.value) return
  changingMarketplaceId.value = marketplace.id
  try {
    await updateItem('marketplaces', { ...marketplace, active: !marketplace.active })
    notify(marketplace.active ? 'Marketplace desativado.' : 'Marketplace ativado.')
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Não foi possível atualizar o status do marketplace.', 'info')
  } finally {
    changingMarketplaceId.value = ''
  }
}
const reconnectConnection = async (integration: any) => {
  if (!integration?.id || connectionActionId.value) return
  const platformName = marketplacePlatformName(integration)
  if (!window.confirm(`A ${platformName} vai autorizar a conta que estiver aberta no navegador. Para conectar outra conta, troque de usuário antes de continuar.`)) return
  connectionActionId.value = integration.id
  try {
    window.location.href = await startMarketplaceOAuth(integration.platform)
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Não foi possível iniciar a reconexão.', 'info')
    connectionActionId.value = ''
  }
}
const disconnectConnection = async (integration: any) => {
  if (!integration?.id || connectionActionId.value) return
  const platformName = marketplacePlatformName(integration)
  if (!window.confirm(`Desconectar esta conta da ${platformName}?\n\n${integration.connectionName || integration.accountExternalId}\n\nO histórico de pedidos será preservado.`)) return
  connectionActionId.value = integration.id
  try {
    await disconnectMarketplaceIntegration(integration.id)
    notify(`Conta da ${platformName} desconectada. O histórico foi preservado.`)
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Não foi possível desconectar a conta.', 'info')
  } finally {
    connectionActionId.value = ''
  }
}
const openConnectionOrderForm = (integration: any, mode: 'sync' | 'reprocess' = 'sync') => {
  if (!integration?.id || connectionActionId.value) return
  if (orderSyncForm.integrationId === integration.id && orderSyncForm.mode === mode) {
    orderSyncForm.integrationId = ''
    orderSyncForm.externalOrderId = ''
    return
  }
  orderSyncForm.integrationId = integration.id
  orderSyncForm.externalOrderId = ''
  orderSyncForm.mode = mode
}
const closeConnectionOrderForm = () => {
  orderSyncForm.integrationId = ''
  orderSyncForm.externalOrderId = ''
}
const syncConnectionOrder = async (integration: any) => {
  const externalOrderId = orderSyncForm.externalOrderId.trim()
  if (!integration?.id || integration.id !== orderSyncForm.integrationId || !externalOrderId || connectionActionId.value) return
  const reprocess = orderSyncForm.mode === 'reprocess'
  connectionActionId.value = integration.id
  try {
    await syncMarketplaceOrder(integration.id, externalOrderId)
    notify(reprocess ? 'Pedido reprocessado com sucesso.' : 'Pedido sincronizado com sucesso.')
    closeConnectionOrderForm()
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Não foi possível sincronizar o pedido.', 'info')
  } finally {
    connectionActionId.value = ''
  }
}
const tokenStatusLabel = (integration: any) => {
  if (integration.status === 'error') return 'Erro de conexão'
  if (integration.status === 'disconnected') return 'Desconectada'
  if (integration.tokenExpiresAt && new Date(integration.tokenExpiresAt).getTime() <= Date.now()) return 'Token expirado'
  return 'Conectada'
}
const tokenStatusClass = (integration: any) => ['connected'].includes(integration.status) && tokenStatusLabel(integration) === 'Conectada' ? 'badge--green' : integration.status === 'error' ? 'badge--red' : 'badge--orange'
const formatSyncDate = (value: string | null | undefined) => value ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : 'Ainda não sincronizada'
const formatTokenExpiry = (value: string | null | undefined) => value ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : 'não informado'
const marketplaceOrderLabel = (order: any) => {
  if (['cancelled', 'canceled'].includes(String(order.status || '').toLowerCase())) return 'Cancelado'
  if (String(order.status || '').toLowerCase() === 'refunded') return 'Estornado'
  if (order.fulfillmentStatus === 'fulfilled') return 'Atendimento concluído'
  if (['completed', 'fulfilled'].includes(String(order.status || '').toLowerCase())) return 'Concluído'
  if (order.requiresReview) return 'Revisão manual necessária'
  if (order.status === 'unpaid') return 'Aguardando pagamento'
  if (order.status === 'pending') return 'Aguardando confirmação'
  if (order.fulfillmentStatus === 'reserved') return 'Estoque reservado'
  if (order.fulfillmentStatus === 'partial_production') return 'Aguardando produção'
  if (order.fulfillmentStatus === 'awaiting_material') return 'Aguardando material'
  if (order.printJobStatus === 'awaiting_confirmation') return 'Aguardando confirmação'
  if (order.printJobStatus === 'queued') return 'Liberado para fila'
  if (order.printJobStatus === 'completed') return 'Impressão concluída'
  if (order.printJobStatus) return order.printJobStatus
  return 'Aguardando vínculo'
}
const marketplaceOrderBadgeClass = (order: any) => {
  if (['cancelled', 'canceled', 'refunded'].includes(String(order.status || '').toLowerCase())) return 'badge--red'
  if (order.requiresReview) return 'badge--orange'
  if (order.fulfillmentStatus === 'fulfilled') return 'badge--green'
  if (order.fulfillmentStatus === 'awaiting_material') return 'badge--red'
  if (order.printJobStatus === 'awaiting_confirmation') return 'badge--orange'
  if (order.printJobStatus === 'queued') return 'badge--green'
  if (order.printJobStatus === 'cancelled') return 'badge--red'
  return 'badge--gray'
}
const canLinkMarketplaceOrder = (order: any) => !order.printJobId && !order.fulfillmentPlanId && !order.requiresReview && !['completed', 'fulfilled', 'cancelled', 'canceled', 'refunded'].includes(String(order.status || '').toLowerCase()) && !['completed', 'fulfilled', 'cancelled'].includes(String(order.fulfillmentStatus || '').toLowerCase())
const loadMarketplacePage = async (reset = true) => {
  if (activeSection.value !== 'pedidos') return
  if (reset) marketplacePage.value = 0
  const requestId = ++marketplaceRequestId
  marketplacePageLoading.value = true
  marketplacePageError.value = ''
  marketplacePageItems.value = []
  try {
    const result = await loadMarketplaceOrdersPage({ limit: marketplacePageSize.value, offset: marketplacePage.value * marketplacePageSize.value })
    if (requestId !== marketplaceRequestId) return
    marketplacePageItems.value = result.items
    marketplaceTotal.value = result.total
  } catch (error: any) {
    if (requestId !== marketplaceRequestId) return
    marketplacePageError.value = error?.data?.error || error?.message || 'Não foi possível carregar os pedidos do marketplace.'
  } finally { if (requestId === marketplaceRequestId) marketplacePageLoading.value = false }
}
const changeMarketplacePage = (page: number) => { const maxPage = Math.max(0, Math.ceil(marketplaceTotal.value / marketplacePageSize.value) - 1); marketplacePage.value = Math.min(Math.max(0, page), maxPage); void loadMarketplacePage(false) }
const linkOrderProduct = async (order: any) => {
  const productId = selectedProductByOrder[order.id] || order.suggestedProductId || order.mappedProductId || ''
  if (!order.id || !productId || linkingOrderId.value || !canLinkMarketplaceOrder(order)) return
  linkingOrderId.value = order.id
  try {
    await linkMarketplaceOrderProduct(order.id, productId)
    notify('Pedido vinculado ao produto. Confirme na tela de impressoras antes de imprimir.')
    await loadMarketplacePage(false)
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Não foi possível vincular o pedido.', 'info')
  } finally {
    linkingOrderId.value = ''
  }
}
const refreshOrdersIfNeeded = () => activeSection.value === 'pedidos' ? loadMarketplacePage() : Promise.resolve()
onMounted(() => {
  void refreshOrdersIfNeeded()
  if (route.query.oauth === 'connected' && ['mercado_livre', 'shopee'].includes(String(route.query.platform))) {
    const platformName = route.query.platform === 'shopee' ? 'Shopee' : 'Mercado Livre'
    notify(`Conta da ${platformName} conectada com sucesso.`)
    void router.replace({ query: {} })
  }
})
watch(() => route.fullPath, () => { void refreshOrdersIfNeeded() })
</script>

<template>
  <div>
    <PageHeader title="Marketplaces" :subtitle="pageSubtitle"><a v-if="activeSection === 'canais'" class="btn btn--primary" href="/marketplaces/novo"><UiIcon name="plus" />Adicionar canal</a><a v-else-if="activeSection === 'conexoes'" class="btn btn--primary" href="/marketplaces/novo"><UiIcon name="plus" />Conectar conta</a></PageHeader>
    <nav class="section-tabs" aria-label="Seções de marketplaces">
      <NuxtLink to="/marketplaces?secao=canais" :class="{ active: activeSection === 'canais' }" :aria-current="activeSection === 'canais' ? 'page' : undefined">Canais e taxas</NuxtLink>
      <NuxtLink to="/marketplaces?secao=conexoes" :class="{ active: activeSection === 'conexoes' }" :aria-current="activeSection === 'conexoes' ? 'page' : undefined">Contas conectadas</NuxtLink>
      <NuxtLink to="/marketplaces?secao=pedidos" :class="{ active: activeSection === 'pedidos' }" :aria-current="activeSection === 'pedidos' ? 'page' : undefined">Pedidos</NuxtLink>
    </nav>
    <section v-if="activeSection === 'conexoes'" class="integration-availability">
      <header><div><span>INTEGRAÇÕES OFICIAIS</span><h2>Disponibilidade por canal</h2><p>Você pode configurar taxas manualmente em qualquer canal. A importação automática depende da integração oficial.</p></div><span class="integration-availability__legend"><i />{{ integrationAvailability.filter(item => item.status === 'Disponível').length }} integrações disponíveis</span></header>
      <div class="integration-availability__grid">
        <article v-for="item in integrationAvailability" :key="item.id" :class="{ 'is-pending': item.status === 'Em breve' }">
          <MarketplaceLogo :platform="item.id" :name="item.name" :size="34" />
          <div><strong>{{ item.name }}</strong><small>{{ item.description }}</small></div>
          <span class="badge" :class="item.badge">{{ item.status }}</span>
        </article>
      </div>
    </section>
    <div v-if="activeSection !== 'pedidos'" class="marketplace-layout">
      <div>
        <div v-if="activeSection === 'canais'" class="metrics-grid metrics-grid--4"><MetricCard label="Canais Cadastrados" :value="formatNumber(marketplaces.length)" icon="store" :change="`${metrics.activeMarketplaces.value} ativos`" :show-sparkline="false" /><MetricCard label="Taxa Média" :value="metrics.percent(metrics.marketplaceAverageFee.value)" icon="percent" change="Sobre o valor bruto" color="green" :show-sparkline="false" /><MetricCard label="Maior Receita Líquida" :value="formatCurrency(metrics.bestMarketplace.value?.net || 0)" icon="trend" :change="metrics.bestMarketplace.value?.name || '-'" color="green" :show-sparkline="false" /><MetricCard label="Maior Taxa" :value="metrics.percent(metrics.highestFeeMarketplace.value ? feeRate(metrics.highestFeeMarketplace.value) : 0)" icon="percent" :change="metrics.highestFeeMarketplace.value?.name || '-'" color="orange" :show-sparkline="false" /></div>
        <PanelCard v-if="activeSection === 'canais'" title="Seus canais" subtitle="Acompanhe resultados e consulte as taxas de cada canal.">
          <div class="filters" style="border:0;box-shadow:none;margin:-8px -10px 5px"><div class="field"><label>Canal</label><select v-model="marketplaceFilter"><option v-for="option in marketplaceOptions" :key="option">{{option}}</option></select></div><div class="field field--search"><label>Buscar</label><div class="search-field"><UiIcon name="search" :size="16" /><input v-model="marketplaceSearch" placeholder="Buscar marketplace..."></div></div><button class="btn" type="button" @click="clearMarketplaceFilters"><UiIcon name="close" />Limpar</button></div>
          <div v-if="!filteredMarketplaces.length" class="empty-state"><div><div class="empty-state__icon"><UiIcon name="store" /></div><h3>Nenhum canal encontrado</h3><p>{{ marketplaces.length ? 'Ajuste ou limpe os filtros para visualizar outros canais.' : 'Adicione um canal para configurar taxas e acompanhar resultados.' }}</p><button v-if="marketplaces.length" class="btn" type="button" @click="clearMarketplaceFilters">Limpar filtros</button><NuxtLink v-else class="btn btn--primary" to="/marketplaces/novo">Adicionar canal</NuxtLink></div></div>
          <div v-else class="channel-list">
            <article v-for="m in filteredMarketplaces" :key="m.id || m.name" class="channel-card">
              <div class="channel-card__header"><div class="channel-card__identity"><MarketplaceLogo :platform="m.platform" :name="m.name" :short="m.short" :size="36" /><div><strong>{{ m.name }}</strong><div class="channel-card__badges"><span class="badge" :class="connectionClass(m)">{{ connectionLabel(m) }}</span><span class="badge" :class="m.active ? 'badge--green' : 'badge--gray'">{{ m.active ? 'Ativo' : 'Inativo' }}</span></div></div></div><div class="channel-card__actions"><button class="btn btn--compact" type="button" @click="editMarketplace(m)">Editar</button><button class="btn btn--compact" type="button" :disabled="changingMarketplaceId === m.id" @click="toggleMarketplace(m)">{{ m.active ? 'Desativar' : 'Ativar' }}</button><button class="btn btn--compact" type="button" :disabled="changingMarketplaceId === m.id" @click="removeMarketplace(m)">Excluir</button></div></div>
              <dl class="channel-card__stats"><div><dt>Receita bruta</dt><dd>{{ formatCurrency(m.gross) }}</dd></div><div><dt>Receita líquida</dt><dd class="money-positive">{{ formatCurrency(m.net) }}</dd></div><div><dt>Pedidos</dt><dd>{{ m.orders }}</dd></div></dl>
              <details class="channel-card__details"><summary>Ver taxas</summary><dl><div><dt>Comissão</dt><dd>{{ m.commission }}%</dd></div><div><dt>Tarifa fixa</dt><dd>{{ formatCurrency(m.fixed) }}</dd></div><div><dt>Taxa financeira</dt><dd>{{ m.financial }}%</dd></div><div><dt>Custo de anúncio</dt><dd>{{ m.ads }}%</dd></div><div><dt>Outras tarifas</dt><dd>{{ m.others }}%</dd></div></dl></details>
            </article>
          </div>
          <div class="table-footer"><span>Exibindo {{ filteredMarketplaces.length }} de {{ marketplaces.length }} marketplaces</span><div class="pagination"><button class="page-btn active">1</button></div></div>
        </PanelCard>
        <PanelCard v-if="activeSection === 'conexoes'" title="Contas conectadas" subtitle="Cada conta OAuth recebe pedidos separadamente. As taxas ficam configuradas no canal correspondente." style="margin-top:12px">
          <div v-for="integration in marketplaceConnections" :key="integration.id" class="connection-row">
            <div>
              <strong>{{ integration.connectionName || marketplacePlatformName(integration) }}</strong>
              <small style="display:block;color:var(--muted)">Conta {{ integration.accountExternalId || 'protegida' }} · Última sincronização: {{ formatSyncDate(integration.lastSyncAt) }} · Token expira: {{ formatTokenExpiry(integration.tokenExpiresAt) }}</small>
              <div v-if="integration.lastError" class="connection-error">
                <small>{{ integration.lastError }}</small>
                <button type="button" class="connection-error__retry" :disabled="connectionActionId === integration.id" @click="openConnectionOrderForm(integration, 'reprocess')"><UiIcon name="refresh" :size="13" />Reprocessar pedido</button>
              </div>
              <form v-if="orderSyncForm.integrationId === integration.id" class="connection-order-form" @submit.prevent="syncConnectionOrder(integration)">
                <label :for="`marketplace-order-id-${integration.id}`">ID do pedido na {{ marketplacePlatformName(integration) }}</label>
                <div class="connection-order-form__controls">
                  <input :id="`marketplace-order-id-${integration.id}`" v-model="orderSyncForm.externalOrderId" type="text" maxlength="100" autocomplete="off" required :placeholder="orderSyncForm.mode === 'reprocess' ? 'Informe o pedido que falhou' : 'Ex.: 2000000000000000'" />
                  <button class="btn btn--compact" type="submit" :disabled="connectionActionId === integration.id || !orderSyncForm.externalOrderId.trim()">{{ connectionActionId === integration.id ? 'Enviando...' : orderSyncForm.mode === 'reprocess' ? 'Reprocessar' : 'Sincronizar' }}</button>
                  <button class="btn btn--ghost btn--compact" type="button" :disabled="connectionActionId === integration.id" @click="closeConnectionOrderForm">Cancelar</button>
                </div>
                <small>{{ orderSyncForm.mode === 'reprocess' ? 'O pedido será consultado novamente na conta conectada.' : 'A sincronização consulta o pedido diretamente na conta conectada.' }}</small>
              </form>
            </div>
            <div class="connection-row__actions"><span class="badge" :class="tokenStatusClass(integration)">{{ tokenStatusLabel(integration) }}</span><button type="button" class="row-action" :disabled="connectionActionId === integration.id" title="Sincronizar pedido por ID" aria-label="Sincronizar pedido por ID" @click="openConnectionOrderForm(integration)"><UiIcon name="refresh" :size="15" /></button><button type="button" class="row-action" :disabled="connectionActionId === integration.id" title="Reconectar autorização" :aria-label="`Reconectar autorização da ${marketplacePlatformName(integration)}`" @click="reconnectConnection(integration)"><UiIcon name="refresh" :size="15" /></button><button type="button" class="row-action" :disabled="connectionActionId === integration.id" title="Desconectar conta" :aria-label="`Desconectar conta da ${marketplacePlatformName(integration)}`" @click="disconnectConnection(integration)"><UiIcon name="close" :size="15" /></button></div>
          </div>
          <div v-if="!marketplaceConnections.length" class="connection-empty"><span><UiIcon name="store" :size="18" /></span><div><strong>Nenhuma conta conectada</strong><small>Conecte uma conta do Mercado Livre. A Shopee será liberada após a avaliação.</small></div><NuxtLink class="btn btn--compact" to="/marketplaces/novo">Conectar Mercado Livre</NuxtLink></div>
        </PanelCard>
      </div>
      <aside v-if="activeSection === 'canais'">
        <details class="simulation">
          <summary>Simular taxas</summary>
          <PanelCard title="Simulação de taxas" subtitle="Estimativa com as taxas cadastradas, sem custo de produção ou frete.">
            <div class="field"><label for="simulation-value">Valor da venda</label><input id="simulation-value" v-model.number="saleValue" type="number" min="0.01" step="0.01" :aria-invalid="!validSaleValue" aria-describedby="simulation-value-help"></div>
            <small id="simulation-value-help" class="simulation-help">{{ validSaleValue ? 'O mesmo valor será usado para comparar todos os canais cadastrados.' : 'Informe um valor maior que zero para simular.' }}</small>
            <div class="field" style="margin-top:10px"><label for="simulation-channel">Selecionar marketplace</label><select id="simulation-channel" v-model="selectedName" :disabled="!marketplaces.length"><option v-for="m in marketplaces" :key="m.name">{{m.name}}</option></select></div>
            <div class="detail-list" style="margin-top:8px"><div class="detail-list__row"><span>Comissão ({{selected.commission}}%)</span><strong>- {{formatCurrency(fees.commission)}}</strong></div><div class="detail-list__row"><span>Tarifa fixa</span><strong>- {{formatCurrency(fees.fixed)}}</strong></div><div class="detail-list__row"><span>Taxa financeira</span><strong>- {{formatCurrency(fees.financial)}}</strong></div><div class="detail-list__row"><span>Custo de anúncio</span><strong>- {{formatCurrency(fees.ads)}}</strong></div><div class="detail-list__row"><span>Outras tarifas</span><strong>- {{formatCurrency(fees.others)}}</strong></div></div>
            <div class="summary-box"><small>Receita líquida estimada</small><strong :class="net < 0 ? 'money-negative' : 'money-positive'" style="display:block;font-size:23px;margin-top:6px">{{formatCurrency(net)}}</strong><span v-if="validSaleValue" class="badge" :class="net < 0 ? 'badge--red' : 'badge--green'" style="margin-top:7px">{{netPercent.toFixed(1)}}% do bruto</span></div>
            <button class="btn btn--wide" type="button" style="margin-top:12px" :disabled="!validSaleValue || !marketplaces.length" :aria-expanded="showComparison && validSaleValue" aria-controls="marketplace-comparison" @click="showComparison = !showComparison">{{ showComparison ? 'Ocultar comparação' : 'Comparar marketplaces' }}</button>
            <div v-if="showComparison && validSaleValue" id="marketplace-comparison" class="table-scroll simulation-comparison">
              <table class="data-table"><caption>Estimativa para {{ formatCurrency(simulationValue) }} por venda</caption><thead><tr><th scope="col">Canal</th><th scope="col">Taxas</th><th scope="col">Receita líquida</th></tr></thead><tbody><tr v-for="channel in marketplaceComparison" :key="channel.id || channel.name"><th scope="row">{{ channel.name }}<small v-if="!channel.active">Inativo</small></th><td>{{ formatCurrency(channel.totalFees) }}</td><td :class="channel.net < 0 ? 'money-negative' : 'money-positive'">{{ formatCurrency(channel.net) }}</td></tr></tbody></table>
            </div>
          </PanelCard>
        </details>
        <PanelCard title="Faturamento por marketplace" style="margin-top:12px"><div class="bar-list"><div v-for="m in marketplaces" :key="m.name" class="bar-row" style="grid-template-columns:75px 1fr auto"><span>{{m.name}}</span><div class="bar-row__track"><div class="bar-row__fill" :style="{width:`${m.gross/(metrics.revenue.value || 1)*100}%`,background:m.color}" /></div><strong>{{formatCurrency(m.gross)}}</strong></div></div></PanelCard>
      </aside>
    </div>
    <PanelCard v-if="activeSection === 'pedidos'" title="Pedidos recebidos dos marketplaces" subtitle="Revise o pedido, confira o SKU e vincule ao produto antes de liberar para impressão." style="margin-top:12px">
      <div v-if="marketplacePageError" class="orders-load-error" role="alert"><span>{{ marketplacePageError }}</span><button class="btn btn--compact" type="button" @click="loadMarketplacePage(false)">Tentar novamente</button></div>
      <div class="table-scroll" :aria-busy="marketplacePageLoading">
        <table class="data-table">
          <thead><tr><th>Pedido</th><th>Canal</th><th>SKU externo</th><th>Produto recebido</th><th>Produto Filamind</th><th>Qtd.</th><th>Valor</th><th>Taxa marketplace</th><th>Frete</th><th>Status</th><th></th></tr></thead>
          <tbody>
            <tr v-for="order in marketplacePageItems" :key="order.id">
              <td><strong>{{ order.externalOrderId || order.id }}</strong></td>
              <td><div class="market-cell"><MarketplaceLogo :platform="order.platform" :name="order.platform" :size="24" /><span>{{ order.platform }}</span></div></td>
              <td>{{ order.externalSku || '-' }}</td>
              <td>{{ order.productName || '-' }}</td>
              <td>
                <select v-model="selectedProductByOrder[order.id]" :disabled="!canLinkMarketplaceOrder(order)" style="min-width:190px">
                  <option :value="order.mappedProductId || order.suggestedProductId || ''">{{ order.mappedProductName || order.suggestedProductName || 'Selecionar produto' }}</option>
                  <option v-for="product in products" :key="product.id || product.sku" :value="product.id">{{ product.name }} - {{ product.sku }}</option>
                </select>
              </td>
              <td>{{ order.quantity }}</td>
              <td>{{ formatCurrency(order.gross) }}</td>
              <td>{{ formatCurrency(order.marketplaceFee) }}</td>
              <td>{{ formatCurrency(order.shipping) }}</td>
              <td><span class="badge" :class="marketplaceOrderBadgeClass(order)" :title="order.reviewReason || ''">{{ marketplaceOrderLabel(order) }}</span></td>
              <td><button v-if="canLinkMarketplaceOrder(order)" type="button" class="btn btn--primary" :disabled="linkingOrderId !== '' || !(selectedProductByOrder[order.id] || order.suggestedProductId || order.mappedProductId)" @click="linkOrderProduct(order)">Vincular</button><small v-if="order.requiresReview" style="display:block;color:var(--muted);max-width:160px">{{ order.reviewReason }}</small></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="!marketplacePageLoading && !marketplacePageError && !marketplacePageItems.length" style="margin-top:10px;color:var(--muted);font-size:12px">Nenhum pedido de marketplace nesta página.</div>
      <div class="table-footer" style="margin-top:12px">
        <span>{{ marketplacePageLoading ? 'Carregando pedidos...' : marketplacePageError ? 'Pedidos indisponíveis' : `Exibindo ${marketplacePageItems.length ? (marketplacePage * marketplacePageSize + 1) : 0}-${marketplacePageItems.length ? marketplacePage * marketplacePageSize + marketplacePageItems.length : 0} de ${marketplaceTotal} pedidos recebidos` }}</span>
        <div class="pagination">
          <button class="page-btn" type="button" :disabled="marketplacePage === 0 || marketplacePageLoading" @click="changeMarketplacePage(marketplacePage - 1)">Anterior</button>
          <button class="page-btn" type="button" :disabled="(marketplacePage + 1) * marketplacePageSize >= marketplaceTotal || marketplacePageLoading" @click="changeMarketplacePage(marketplacePage + 1)">Próxima</button>
          <select v-model.number="marketplacePageSize" :disabled="marketplacePageLoading" aria-label="Pedidos por página" @change="loadMarketplacePage()"><option :value="25">25/página</option><option :value="50">50/página</option><option :value="100">100/página</option></select>
        </div>
      </div>
    </PanelCard>
  </div>
</template>

<style scoped>
.simulation-help{display:block;margin-top:6px;color:var(--muted);font-size:12px;line-height:1.5}.simulation-comparison{margin-top:14px}.simulation-comparison caption{text-align:left;padding:0 0 10px;color:var(--muted);font-size:12px}.simulation-comparison th[scope="row"]{white-space:normal;overflow-wrap:anywhere;min-width:100px}.simulation-comparison th small{display:block;color:var(--muted);font-weight:400}.orders-load-error{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:12px;color:var(--danger,#c0392b);font-size:13px}
.marketplace-layout{display:grid;gap:14px}.marketplace-layout > *{min-width:0}.channel-list{display:grid;gap:10px}.channel-card{border:1px solid var(--line);border-radius:10px;padding:14px}.channel-card__header,.channel-card__identity,.channel-card__actions,.channel-card__badges{display:flex;align-items:center;gap:8px}.channel-card__header{justify-content:space-between;flex-wrap:wrap}.channel-card__identity{min-width:0}.channel-card__identity strong{font-size:14px;overflow-wrap:anywhere}.channel-card__badges{margin-top:5px;flex-wrap:wrap}.channel-card__actions{flex-wrap:wrap}.channel-card__stats,.channel-card__details dl{display:flex;flex-wrap:wrap;gap:18px;margin:14px 0 0}.channel-card dt{color:var(--muted);font-size:12px}.channel-card dd{margin:4px 0 0;font-size:13px;font-weight:700}.channel-card__details{margin-top:14px;border-top:1px solid var(--line);padding-top:10px}.channel-card__details summary,.simulation>summary{cursor:pointer;color:var(--blue);font-weight:700;font-size:13px}.channel-card__details summary:focus-visible,.simulation>summary:focus-visible{outline:3px solid rgba(23,104,242,.25);outline-offset:3px}.simulation{border:1px solid var(--line);border-radius:10px;background:#fff;padding:14px}.simulation[open]>summary{margin-bottom:12px}.marketplace-layout aside{display:grid;gap:12px}.marketplace-layout aside > *{min-width:0}.marketplace-layout aside > * + *{margin-top:0 !important}
@media (min-width:1101px){.marketplace-layout aside{grid-template-columns:1fr 1fr;align-items:start}}
@media (max-width:700px){.channel-card__header{align-items:flex-start;flex-direction:column}.channel-card__actions{width:100%}.channel-card__actions .btn{flex:1;justify-content:center;min-height:40px}.channel-card__stats{gap:12px}.channel-card__stats>div{flex:1 1 100px}}
.integration-availability{margin-bottom:14px;border:1px solid #d9e5f6;border-radius:13px;background:linear-gradient(135deg,#fbfdff,#f2f7ff);padding:16px}.integration-availability>header{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:12px}.integration-availability>header span:first-child{display:block;color:var(--blue);font-size:8px;font-weight:800;letter-spacing:.09em}.integration-availability h2{margin:3px 0;color:#19243a;font-size:14px}.integration-availability p{margin:0;color:var(--muted);font-size:9px}.integration-availability__legend{display:flex;align-items:center;gap:6px;border:1px solid #d8e4f3;border-radius:999px;color:#47617f;background:rgba(255,255,255,.82);padding:6px 9px;font-size:8px;font-weight:750;white-space:nowrap}.integration-availability__legend i{width:7px;height:7px;border-radius:50%;background:#16a36a;box-shadow:0 0 0 3px rgba(22,163,106,.12)}.integration-availability__grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.integration-availability article{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:10px;border:1px solid #dce7f5;border-radius:10px;background:#fff;padding:10px 11px}.integration-availability article.is-pending{background:#fffdf8}.integration-availability article strong,.integration-availability article small{display:block}.integration-availability article strong{color:#253248;font-size:10px}.integration-availability article small{color:var(--muted);margin-top:3px;font-size:8px;line-height:1.4}.connection-empty{display:flex;align-items:center;gap:10px;border:1px dashed #d4dfed;border-radius:10px;background:#fafcff;padding:12px}.connection-empty>span{display:grid;width:36px;height:36px;flex:0 0 auto;place-items:center;border-radius:9px;color:var(--blue);background:var(--blue-soft)}.connection-empty>div{min-width:0;flex:1}.connection-empty strong,.connection-empty small{display:block}.connection-empty strong{color:#2a374b;font-size:10px}.connection-empty small{color:var(--muted);margin-top:3px;font-size:8px}
.market-cell{display:flex;align-items:center;gap:8px;white-space:nowrap}
.connection-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--line)}
.connection-row:last-child{border-bottom:0}
.connection-row__actions{display:flex;align-items:center;gap:6px;white-space:nowrap}
.connection-error{display:flex;align-items:center;flex-wrap:wrap;gap:7px;margin-top:5px}.connection-error small{color:var(--danger,#c0392b);font-size:9px}.connection-error__retry{display:inline-flex;align-items:center;gap:4px;border:1px solid rgba(192,57,43,.26);border-radius:7px;background:#fff7f6;color:var(--danger,#c0392b);padding:4px 7px;font:inherit;font-size:8px;font-weight:800;cursor:pointer}.connection-error__retry:hover:not(:disabled){background:#feeceb}.connection-error__retry:focus-visible{outline:3px solid rgba(192,57,43,.2);outline-offset:2px}.connection-error__retry:disabled{cursor:wait;opacity:.65}
.connection-order-form{display:grid;gap:6px;max-width:560px;margin-top:9px;border:1px solid #d9e5f6;border-radius:9px;background:#f8fbff;padding:10px}.connection-order-form label{color:#3f506b;font-size:9px;font-weight:750}.connection-order-form__controls{display:flex;gap:7px}.connection-order-form input{min-width:0;flex:1;border:1px solid #cfd8e6;border-radius:7px;background:#fff;padding:7px 9px;color:#26334d;font:inherit;font-size:10px}.connection-order-form input:focus-visible{outline:3px solid rgba(23,104,242,.2);border-color:#1768f2}.connection-order-form>small{color:var(--muted);font-size:8px;line-height:1.4}
.section-tabs{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 20px;border-bottom:1px solid var(--line);padding:0 0 10px}
.section-tabs a{flex:0 0 auto;border:1px solid var(--line);border-radius:999px;padding:8px 14px;color:var(--muted);font-size:13px;font-weight:700;text-decoration:none;transition:background .15s ease,border-color .15s ease,color .15s ease}
.section-tabs a:hover,.section-tabs a.active{border-color:#9ebcf8;background:#eef4ff;color:var(--blue)}
.section-tabs a:focus-visible{outline:3px solid rgba(23,104,242,.25);outline-offset:2px}
@media (max-width:980px){.integration-availability__grid{grid-template-columns:1fr}}
@media (max-width:780px){.integration-availability>header{align-items:flex-start;flex-direction:column}.section-tabs{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin;padding:4px 2px 12px;margin-bottom:14px}.section-tabs a{white-space:nowrap}.connection-row,.connection-empty{align-items:flex-start;flex-direction:column}.connection-row__actions{width:100%;justify-content:flex-end}.connection-order-form__controls{flex-wrap:wrap}.connection-order-form input{flex-basis:100%}.connection-order-form__controls .btn{flex:1;justify-content:center}.connection-empty .btn{width:100%}.table-footer{align-items:flex-start;flex-direction:column;gap:10px}.table-footer .pagination{width:100%;justify-content:space-between}}
</style>

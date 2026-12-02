<script setup lang="ts">
const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: [] }>()
const closeButton = ref<HTMLButtonElement | null>(null)
let previousFocus: HTMLElement | null = null
watch(() => props.open, async open => {
  if (open) {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    await nextTick()
    closeButton.value?.focus()
  } else {
    if (previousFocus?.isConnected) previousFocus.focus()
    previousFocus = null
  }
})
const { settings } = useAppData()
const subscriptionAccess = useSubscriptionAccess()
const route = useRouter().currentRoute
const expandedItems = reactive<Record<string, boolean>>({ Relatórios: route.value.path === '/relatorios', Marketplaces: route.value.path === '/marketplaces', Estoque: route.value.path === '/estoque', Configurações: route.value.path.startsWith('/configuracoes/') })
const preferences = computed(() => (settings.value?.preferences as Record<string, unknown> | undefined) || {})
const normalizePath = (path: string) => path.length > 1 ? path.replace(/\/+$/, '') : path
const hasSectionQuery = (to: string) => new URLSearchParams(to.split('?')[1] || '').has('secao')
const childIsActive = (to: string) => {
  const [path, queryString] = to.split('?')
  const [currentPath, currentQueryString] = String(route.value.fullPath || '').split('?')
  if (normalizePath(currentPath) !== normalizePath(path)) return false
  const section = new URLSearchParams(queryString || '').get('secao')
  const currentSection = new URLSearchParams(currentQueryString || '').get('secao')
  return section ? currentSection === section : true
}
const isLocked = (to: string) => subscriptionAccess.isLocked(to)
const targetFor = (to: string) => isLocked(to) ? subscriptionAccess.upgradePath : to

onMounted(() => { void subscriptionAccess.load() })

const sections = [
  {
    label: 'PRINCIPAL',
    items: [
      { label: 'Dashboard', to: '/', icon: 'home' },
      { label: 'Vendas', to: '/vendas', icon: 'cart' },
      { label: 'Produtos', to: '/produtos', icon: 'box' },
      { label: 'Clientes', to: '/clientes', icon: 'users' }
    ]
  },
  {
    label: 'CANAIS DE VENDA',
    items: [
      { label: 'Marketplaces', to: '/marketplaces?secao=canais', icon: 'store', children: [{ label: 'Canais e taxas', to: '/marketplaces?secao=canais' }, { label: 'Contas conectadas', to: '/marketplaces?secao=conexoes' }, { label: 'Pedidos sincronizados', to: '/marketplaces?secao=pedidos' }] }
    ]
  },
  {
    label: 'PRODUÇÃO',
    items: [
      { label: 'Calculadora 3D', to: '/calculadora-3d', icon: 'calculator' },
      { label: 'Impressoras', to: '/impressoras', icon: 'printer' }
    ]
  },
  {
    label: 'ESTOQUE',
    items: [
      { label: 'Estoque', to: '/estoque?secao=visao', icon: 'box', children: [{ label: 'Visão geral', to: '/estoque?secao=visao' }, { label: 'Filamentos', to: '/estoque?secao=filamentos' }, { label: 'Produtos fabricados', to: '/estoque?secao=produtos' }] }
    ]
  },
  {
    label: 'FINANCEIRO',
    items: [
      { label: 'Despesas', to: '/despesas', icon: 'receipt' }
    ]
  },
  {
    label: 'ANÁLISES',
    items: [
      { label: 'Relatórios', to: '/relatorios?secao=financeiro', icon: 'chart', children: [{ label: 'Resultado financeiro', to: '/relatorios?secao=financeiro' }, { label: 'Produtos e vendas', to: '/relatorios?secao=produtos' }, { label: 'Movimentações de estoque', to: '/relatorios?secao=estoque' }, { label: 'Registro de custos e preços', to: '/relatorios?secao=historico' }] },
      { label: 'Metas', to: '/metas', icon: 'target' }
    ]
  },
  {
    label: 'SISTEMA',
    items: [
      { label: 'Configurações', to: '/configuracoes', icon: 'settings', children: [{ label: 'Usuários e permissões', to: '/configuracoes/usuarios' }, { label: 'Segurança', to: '/configuracoes/seguranca' }, { label: 'Integrações', to: '/configuracoes/integracoes' }, { label: 'Backup e dados', to: '/configuracoes/backup' }, { label: 'Privacidade e LGPD', to: '/configuracoes/privacidade' }, { label: 'Ajuda e suporte', to: '/configuracoes/suporte' }] }
    ]
  }
]

watch(() => route.value.path, path => { if (path === '/relatorios') expandedItems['Relatórios'] = true; if (path === '/marketplaces') expandedItems.Marketplaces = true; if (path === '/estoque') expandedItems.Estoque = true; if (path.startsWith('/configuracoes/')) expandedItems.Configurações = true })
</script>

<template>
  <Transition name="sidebar-backdrop">
    <div v-if="open" class="sidebar-backdrop" @click="emit('close')" />
  </Transition>

  <aside id="main-sidebar" class="sidebar" :class="{ 'sidebar--open': open }">
    <div class="sidebar__top">
      <AppLogo :logo-url="String(preferences.logoUrl || '')" brand-name="Filamind" />

      <button ref="closeButton" class="icon-btn sidebar__close" aria-label="Fechar menu" @click="emit('close')">
        <UiIcon name="close" />
      </button>
    </div>

    <nav class="sidebar__nav" aria-label="Navegação principal">
      <div v-for="section in sections" :key="section.label" class="nav-section">
        <span class="nav-section__title">{{ section.label }}</span>

        <div v-for="item in section.items" :key="item.to" class="nav-item-group">
          <NuxtLink
            :to="targetFor(item.to)"
            v-slot="{ href, navigate, isActive, isExactActive }"
            custom
          >
          <a
            :href="href"
            class="nav-item"
            :class="{
              'nav-item--active': item.to === '/' ? isExactActive : isActive,
              'nav-item--locked': isLocked(item.to)
            }"
            :title="isLocked(item.to) ? 'Disponível nos planos pagos — ver planos' : undefined"
            @click="
              event => {
                navigate(event)
                if (item.children) expandedItems[item.label] = !expandedItems[item.label]
                else emit('close')
              }
            "
          >
            <UiIcon :name="item.icon" :size="20" />
            <span>{{ item.label }}</span>
            <UiIcon v-if="isLocked(item.to)" class="nav-item__lock" name="lock" :size="14" />
            <UiIcon v-if="item.children" class="nav-item__chevron" :class="{ 'nav-item__chevron--open': expandedItems[item.label] }" name="down" :size="16" />
          </a>
          </NuxtLink>
          <div v-if="item.children && expandedItems[item.label]" class="nav-submenu">
            <NuxtLink
              v-for="child in item.children"
              :key="child.to"
              :to="targetFor(child.to)"
              v-slot="{ href, navigate, isExactActive }"
              custom
            >
              <a
                :href="href"
                class="nav-submenu__item"
                :class="{
                  'nav-submenu__item--active': hasSectionQuery(child.to) ? childIsActive(child.to) : isExactActive,
                  'nav-submenu__item--locked': isLocked(child.to)
                }"
                @click="event => { navigate(event); emit('close') }"
              >
                <span>{{ child.label }}</span><UiIcon v-if="isLocked(child.to)" name="lock" :size="12" />
              </a>
            </NuxtLink>
          </div>
        </div>
      </div>
    </nav>

    <NuxtLink class="sidebar-support" to="/configuracoes/suporte" @click="emit('close')">
      <UiIcon name="info" :size="18" /><span>Ajuda e suporte</span><UiIcon name="chevron" :size="14" />
    </NuxtLink>
  </aside>
</template>

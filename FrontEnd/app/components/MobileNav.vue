<script setup lang="ts">
const props = defineProps<{ open: boolean }>()
defineEmits<{ toggle: []; navigate: [] }>()
const route = useRouter().currentRoute
const items = [
  { label: 'Início', to: '/', icon: 'home' },
  { label: 'Vendas', to: '/vendas', icon: 'cart' },
  { label: 'Produtos', to: '/produtos', icon: 'box' }
]
const isActive = (path: string) => path === '/' ? route.value.path === '/' : route.value.path === path || route.value.path.startsWith(`${path}/`)
const compact = ref(false)
let lastScrollY = 0
const onScroll = () => {
  const currentY = Math.max(0, window.scrollY)
  if (props.open || currentY < 48) {
    compact.value = false
    lastScrollY = currentY
    return
  }
  const distance = currentY - lastScrollY
  if (Math.abs(distance) < 12) return
  compact.value = distance > 0
  lastScrollY = currentY
}
watch(() => props.open, (open) => { if (open) compact.value = false })
watch(() => route.value.fullPath, () => { compact.value = false; lastScrollY = Math.max(0, window.scrollY) })
onMounted(() => {
  lastScrollY = Math.max(0, window.scrollY)
  window.addEventListener('scroll', onScroll, { passive: true })
})
onBeforeUnmount(() => window.removeEventListener('scroll', onScroll))
</script>

<template>
  <nav class="mobile-nav" :class="{ 'mobile-nav--compact': compact && !open }" aria-label="Navegação rápida" @focusin="compact = false">
    <NuxtLink v-for="item in items" :key="item.to" :to="item.to" class="mobile-nav__item"
      :class="{ 'mobile-nav__item--active': isActive(item.to) }" :aria-label="item.label"
      :aria-current="isActive(item.to) ? 'page' : undefined" @click="$emit('navigate')">
      <UiIcon :name="item.icon" :size="23" />
    </NuxtLink>
    <button class="mobile-nav__item" :class="{ 'mobile-nav__item--active': open || !items.some(item => isActive(item.to)) }"
      type="button" aria-label="Mais áreas" aria-controls="main-sidebar" :aria-expanded="open" @click="$emit('toggle')">
      <UiIcon name="more" :size="23" />
    </button>
  </nav>
</template>

export default defineNuxtRouteMiddleware((to) => {
  const auth = useAuth()
  const publicRoutes = ['/login', '/redefinir-senha', '/verificar-email', '/aceitar-convite']

  if (to.path === '/login') {
    if (auth.ready.value && auth.isAuthenticated.value) return navigateTo('/')
    void auth.restore()
    return
  }

  return auth.restore().then(() => {
    if (publicRoutes.includes(to.path)) {
      if (auth.isAuthenticated.value) return navigateTo('/')
      return
    }

    if (!auth.isAuthenticated.value) {
      return navigateTo('/login')
    }
  })
})

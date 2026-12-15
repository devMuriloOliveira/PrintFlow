export default defineNuxtConfig({
  compatibilityDate: '2026-08-01',
  ssr: false,
  devtools: { enabled: false },
  nitro: { preset: 'static' },
  routeRules: { '/_nuxt/**': { headers: { 'cache-control': 'public, max-age=31536000, immutable' } } },
  hooks: {
    'build:manifest'(manifest) {
      // CSS selects one hero format; prefetching both defeats the smaller image.
      for (const resource of Object.values(manifest)) {
        if (/(?:^|\/)imagemLoginEntrar\.[\w-]+\.(?:png|webp)$/.test(resource.file)) {
          resource.prefetch = false
          resource.preload = false
        }
      }
    }
  },
  runtimeConfig: {
    public: {
      apiBase: process.env.NUXT_PUBLIC_API_BASE || 'https://printflow-api-4y5l.onrender.com',
      googleClientId: process.env.NUXT_PUBLIC_GOOGLE_CLIENT_ID || '',
      useMockData: process.env.NUXT_PUBLIC_USE_MOCK_DATA || 'false',
      agentWindowsDownloadUrl: process.env.NUXT_PUBLIC_AGENT_WINDOWS_DOWNLOAD_URL || '',
      agentWindowsDevCertificateUrl: process.env.NUXT_PUBLIC_AGENT_WINDOWS_DEV_CERTIFICATE_URL || '',
      agentLocalUrl: process.env.NUXT_PUBLIC_AGENT_LOCAL_URL || 'http://127.0.0.1:17873'
    }
  },
  css: ['~/assets/css/main.css'],
  app: {
    head: {
      htmlAttrs: { lang: 'pt-BR' },
      title: 'Filamind',
      meta: [
        { name: 'description', content: 'Gestao financeira e operacional para impressao 3D' },
        { name: 'theme-color', content: '#1768f2' }
      ],
      link: [
        { rel: 'icon', type: 'image/png', href: '/favicon.png' },
        { rel: 'manifest', href: '/manifest.webmanifest' },
        { rel: 'apple-touch-icon', href: '/app-icon-180.png' },
        { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        { rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap' }
      ]
    }
  }
})

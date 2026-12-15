<script setup lang="ts">
definePageMeta({ layout: false })
const route = useRoute()
const config = useRuntimeConfig()
const auth = useAuth()
const status = ref<'loading' | 'success' | 'error' | 'request'>('loading')
const message = ref('Validando seu e-mail...')
const resendEmail = ref('')
const resendLoading = ref(false)
const resendMessage = ref('')
const resendError = ref('')

const requestResend = async () => {
  if (resendLoading.value || !resendEmail.value.trim()) return
  resendLoading.value = true
  resendMessage.value = ''
  resendError.value = ''
  try {
    await auth.resendEmailVerification(resendEmail.value.trim())
    resendMessage.value = 'Solicitação recebida. Se houver um cadastro pendente para este e-mail, confira sua caixa de entrada e spam. Aguarde alguns minutos antes de solicitar novamente.'
  } catch (error: any) {
    resendError.value = Number(error?.statusCode || error?.status || error?.response?.status) === 429
      ? 'Aguarde alguns minutos antes de solicitar outra confirmação.'
      : 'Não foi possível solicitar a confirmação. Verifique sua conexão e tente novamente.'
  } finally { resendLoading.value = false }
}

onMounted(async () => {
  const token = String(route.query.token || '')
  if (!token) { status.value = 'request'; message.value = 'Informe o e-mail usado no cadastro para solicitar outra confirmação.'; return }
  try {
    await $fetch(`${String(config.public.apiBase || '').replace(/\/$/, '')}/api/auth/verify-email`, { method: 'POST', body: { token } })
    status.value = 'success'; message.value = 'E-mail confirmado. Agora você já pode entrar.'
  } catch { status.value = 'error'; message.value = 'Não foi possível confirmar o e-mail. O link pode ter expirado ou já ter sido usado. Você pode solicitar outra confirmação abaixo.' }
})
</script>

<template>
  <main class="auth-page verification-page">
    <section class="auth-panel verification-panel" aria-labelledby="verification-title">
      <div class="auth-brand"><AppLogo /><p>Segurança para sua operação.</p></div>
      <div class="auth-form verification-content">
        <span class="auth-kicker">Confirmação de e-mail</span>
        <h1 id="verification-title">{{ status === 'loading' ? 'Aguarde' : status === 'success' ? 'Tudo certo' : status === 'request' ? 'Confirme seu e-mail' : 'Confira seu link' }}</h1>
        <p :class="status === 'error' ? 'auth-error' : 'auth-hint'" :role="status === 'error' ? 'alert' : 'status'">{{ message }}</p>
        <form v-if="status === 'request' || status === 'error'" class="verification-resend" :aria-busy="resendLoading" @submit.prevent="requestResend">
          <label class="field"><span>E-mail do cadastro</span><input v-model="resendEmail" type="email" autocomplete="email" required maxlength="254" placeholder="voce@empresa.com" :disabled="resendLoading"></label>
          <button class="btn btn--primary auth-submit" type="submit" :disabled="resendLoading">{{ resendLoading ? 'Solicitando...' : 'Solicitar nova confirmação' }}</button>
          <p v-if="resendMessage" class="verification-message" role="status">{{ resendMessage }}</p>
          <p v-if="resendError" class="auth-error" role="alert">{{ resendError }}</p>
        </form>
        <NuxtLink class="verification-back" to="/login">Ir para o login</NuxtLink>
      </div>
    </section>
  </main>
</template>

<style scoped>
.verification-page{display:grid;min-height:100svh;place-items:center;box-sizing:border-box;padding:24px;background:var(--canvas);color:var(--ink)}
.verification-panel{width:min(980px,100%);min-width:0}
.auth-brand{display:flex;flex-direction:column;justify-content:center;gap:16px;padding:40px;background:var(--ink)}
.auth-brand p{margin:0;color:#fff;font-size:14px;line-height:1.5}
.verification-content{min-width:0}
.verification-content h1{line-height:1.2}
.verification-content p{margin:0;line-height:1.6;overflow-wrap:anywhere}
.auth-hint{color:var(--muted);font-size:14px}
.verification-resend{display:grid;gap:16px;min-width:0}
.field{display:grid;gap:8px;font-size:13px;font-weight:700}
.field input{box-sizing:border-box;width:100%;min-width:0;min-height:46px;border:1px solid var(--line);border-radius:8px;padding:12px;color:var(--ink);background:var(--surface);font:inherit;font-size:16px}
.auth-submit{min-height:46px;white-space:normal;line-height:1.5}
.auth-submit:disabled{cursor:wait;opacity:.65}
.verification-back{justify-self:start;color:var(--blue);font-size:13px;font-weight:750;line-height:1.5;text-underline-offset:3px}
.verification-message{border:1px solid var(--line);border-radius:8px;padding:12px;background:var(--blue-soft);color:var(--ink);font-size:13px}
.verification-content input:focus-visible,.verification-content a:focus-visible,.verification-content button:focus-visible{outline:2px solid var(--blue);outline-offset:3px}
@media(max-width:760px){.verification-page{padding:16px}.verification-panel{min-height:auto;grid-template-columns:minmax(0,1fr)}.auth-brand{padding:24px}.verification-content{padding:24px}}
@media(max-width:380px){.verification-page{padding:12px}.auth-brand,.verification-content{padding:20px}}
</style>

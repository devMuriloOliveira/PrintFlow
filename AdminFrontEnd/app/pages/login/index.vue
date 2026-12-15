<script setup lang="ts">
const session = useAdminSession()
const email = ref('')
const password = ref('')
const loading = ref(false)
const error = ref('')
const challenge = ref('')
const code = ref('')
const useRecoveryCode = ref(false)
const resetLostAuthenticator = ref(false)
const mfaResetCompleted = ref(false)
const adminAccessConfirmed = ref(false)
const recoverySuccess = ref<HTMLElement | null>(null)
const codeInput = ref<HTMLInputElement | null>(null)
const emailInput = ref<HTMLInputElement | null>(null)

const resetMfa = () => { challenge.value = ''; code.value = ''; useRecoveryCode.value = false; resetLostAuthenticator.value = false }
const switchMfaMethod = async () => {
  if (loading.value) return
  useRecoveryCode.value = !useRecoveryCode.value
  resetLostAuthenticator.value = false
  code.value = ''; error.value = ''
  await nextTick(); codeInput.value?.focus()
}
const cancelMfa = async () => { resetMfa(); error.value = ''; password.value = ''; await nextTick(); emailInput.value?.focus() }
const returnToLogin = async () => { mfaResetCompleted.value = false; adminAccessConfirmed.value = false; await cancelMfa() }

onMounted(async () => { await session.restore(); if (session.token.value) await navigateTo('/') })

const submit = async () => {
  loading.value = true; error.value = ''
  try {
    if (challenge.value) {
      const result = await session.completeMfaLogin(challenge.value, useRecoveryCode.value ? '' : code.value, useRecoveryCode.value ? code.value : '', useRecoveryCode.value && resetLostAuthenticator.value)
      resetMfa()
      if (result.mfaReset) { mfaResetCompleted.value = true; adminAccessConfirmed.value = result.adminAuthorized === true; password.value = ''; await nextTick(); recoverySuccess.value?.focus(); return }
    }
    else {
      const result = await session.login(email.value, password.value)
      if (result.mfaRequired) { challenge.value = result.challengeToken; await nextTick(); codeInput.value?.focus(); return }
    }
    await navigateTo('/')
  }
  catch {
    const wasMfaChallenge = Boolean(challenge.value)
    error.value = wasMfaChallenge ? 'Não foi possível confirmar o código. Inicie o acesso novamente.' : 'Acesso administrativo não autorizado.'
    resetMfa()
    if (wasMfaChallenge) { await nextTick(); emailInput.value?.focus() }
  }
  finally { loading.value = false }
}
</script>
<template>
  <main class="login-page"><form class="login-box" @submit.prevent="submit">
    <span class="eyebrow">FILAMIND</span><h1>Administração da plataforma</h1>
    <p>Área restrita a superadministradores autorizados.</p>
    <div v-if="mfaResetCompleted" class="recovery-success">
      <h2 ref="recoverySuccess" tabindex="-1">Autenticador removido</h2>
      <p role="status">A verificação em duas etapas está desativada e os códigos de recuperação anteriores foram invalidados. No painel do cliente, abra Configurações &gt; Segurança e configure um novo autenticador para proteger a conta.</p>
      <p v-if="!adminAccessConfirmed">A remoção foi confirmada, mas não foi possível confirmar o acesso à área administrativa. Entre novamente para tentar acessar o painel.</p>
      <NuxtLink v-if="adminAccessConfirmed" to="/">Continuar para a administração</NuxtLink>
      <button v-else type="button" @click="returnToLogin">Voltar ao login</button>
    </div>
    <template v-else>
    <label v-if="!challenge">E-mail<input ref="emailInput" v-model="email" type="email" autocomplete="username" required></label>
    <label v-if="!challenge">Senha<input v-model="password" type="password" autocomplete="current-password" required></label>
    <template v-if="challenge">
      <label>{{ useRecoveryCode ? 'Código de recuperação' : 'Código do aplicativo autenticador' }}<input ref="codeInput" v-model="code" :inputmode="useRecoveryCode ? 'text' : 'numeric'" :autocomplete="useRecoveryCode ? 'off' : 'one-time-code'" :maxlength="useRecoveryCode ? 64 : 8" :aria-describedby="useRecoveryCode ? 'admin-recovery-hint' : undefined" autocapitalize="off" spellcheck="false" required></label>
      <p v-if="useRecoveryCode" id="admin-recovery-hint">Use um código salvo anteriormente. Cada código só funciona uma vez.</p>
      <div v-if="useRecoveryCode" class="recovery-reset"><label><input v-model="resetLostAuthenticator" type="checkbox" :disabled="loading" aria-describedby="admin-reset-hint"><span>Remover o autenticador perdido ao entrar</span></label><p id="admin-reset-hint">Esta opção desativa a verificação em duas etapas e invalida todos os códigos de recuperação. Depois, abra Configurações &gt; Segurança no painel do cliente e configure um novo autenticador.</p></div>
      <div class="mfa-options"><button type="button" :disabled="loading" @click="switchMfaMethod">{{ useRecoveryCode ? 'Usar aplicativo autenticador' : 'Usar código de recuperação' }}</button><button type="button" :disabled="loading" @click="cancelMfa">Voltar ao login</button></div>
    </template>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <button :disabled="loading" type="submit">{{ loading ? 'Verificando...' : challenge ? 'Confirmar código' : 'Acessar administração' }}</button>
    </template>
  </form></main>
</template>

<style scoped>
.login-box .recovery-reset{border:1px solid var(--line);border-radius:8px;padding:12px}.login-box .recovery-reset label{display:flex;align-items:flex-start;gap:8px;margin:0;font-size:12px;cursor:pointer}.login-box .recovery-reset input{width:16px;min-height:16px;height:16px;flex:none;margin:2px 0 0;accent-color:var(--blue)}.login-box .recovery-reset p{margin:8px 0 0;font-size:12px}.recovery-success h2{font-size:18px}.recovery-success a{display:block;color:var(--blue);font-weight:700}.recovery-success a:focus-visible{outline:2px solid var(--blue);outline-offset:3px}
.mfa-options{display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between}.login-box .mfa-options button{width:auto;min-height:36px;margin-top:0;border:0;background:transparent;box-shadow:none;color:var(--blue);padding:4px 0;font:inherit;font-size:12px;text-align:left;cursor:pointer}.mfa-options button:focus-visible{outline:2px solid var(--blue);outline-offset:3px}
</style>

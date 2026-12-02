const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

function setup() {
  const source = fs.readFileSync(path.join(__dirname, '../app/pages/notificacoes/index.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const js = ts.transpileModule(source + '\nglobalThis.page = { loadHistory, history, page, hasNext, historyError, notifications, openNotification }', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = []
  const context = {
    ...vue, exports: {}, require: () => ({ notificationDestination: () => '' }), Date,
    onMounted: () => {}, useRuntimeConfig: () => ({ public: { apiBase: '' } }),
    useAuth: () => ({ authHeaders: vue.ref({ Authorization: 'test' }) }),
    useAppData: () => ({ settings: vue.ref({ preferences: {} }) }),
    useOperationalNotifications: () => ({ unreadCount: vue.ref(0), loading: vue.ref(false), refreshNotifications: async () => {} }),
    useUi: () => ({ notify: () => {} }),
    $fetch: (url, options) => new Promise((resolve, reject) => calls.push({ url, options, resolve, reject }))
  }
  vm.runInNewContext(js, context)
  return { page: context.page, calls }
}

test('histórico navega para registros antigos e identifica a última página', async () => {
  const { page, calls } = setup()
  const first = page.loadHistory(0)
  assert.equal(calls[0].options.query.offset, 0)
  assert.equal(calls[0].options.query.limit, 26)
  calls[0].resolve(Array.from({ length: 26 }, (_, i) => ({ id: String(i), type: 'test' })))
  await first
  assert.equal(page.history.value.length, 25)
  assert.equal(page.hasNext.value, true)
  const next = page.loadHistory(1)
  assert.equal(calls[1].options.query.offset, 25)
  calls[1].resolve([{ id: 'old', type: 'test' }])
  await next
  assert.equal(page.page.value, 1)
  assert.equal(page.history.value[0].id, 'old')
  assert.equal(page.hasNext.value, false)
})

test('falha preserva página e permite repetir; resposta antiga não substitui a nova', async () => {
  const { page, calls } = setup()
  const old = page.loadHistory(0)
  const latest = page.loadHistory(1)
  calls[1].reject(new Error('offline'))
  await latest
  calls[0].resolve([{ id: 'old', type: 'test' }])
  await old
  assert.equal(page.historyError.value, true)
  assert.equal(page.page.value, 0)
  assert.equal(page.history.value.length, 0)
  const retry = page.loadHistory(1)
  calls[2].resolve([{ id: 'new', type: 'test' }])
  await retry
  assert.equal(page.historyError.value, false)
  assert.equal(page.history.value[0].id, 'new')
})

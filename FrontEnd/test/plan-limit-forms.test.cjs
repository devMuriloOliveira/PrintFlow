const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

function setup(kind, editing = false) {
  const file = kind === 'filaments' ? '../app/pages/filamentos/novo/index.vue' : '../app/pages/metas/nova/index.vue'
  const source = fs.readFileSync(path.join(__dirname, file), 'utf8')
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1].replace(/^import .*$/gm, '')
  const code = ts.transpileModule(`${script}\nglobalThis.page = { save, form }`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const state = { calls: [], notifications: [], reject: false }
  const context = { ...vue, onMounted: () => {}, useRoute: () => ({ query: editing ? { id: '1' } : {} }),
    useAppData: () => ({ filaments: vue.ref([]), goals: vue.ref([]),
      createItem: async resource => { state.calls.push(['create', resource]); if (state.reject) throw { data: { error: 'O plano atual permite no maximo 1 goals.' } } },
      updateItem: async resource => state.calls.push(['update', resource]) }),
    useSubscriptionAccess: () => ({ load: async force => state.calls.push(['refresh', force]), refreshAfterLimitError: async () => { state.calls.push(['limit-error']); return true } }),
    useUi: () => ({ notify: (...args) => state.notifications.push(args) }), navigateTo: () => {}, formatCurrency: String, formatNumber: String }
  vm.runInNewContext(code, context)
  if (kind === 'filaments') Object.assign(context.page.form, { name: 'PLA', maker: 'Marca', color: 'Preto', cost: 100 })
  else Object.assign(context.page.form, { name: 'Meta', target: 100, start: '2026-01-01', end: '2026-12-31' })
  return { ...state, page: context.page, setReject: value => { state.reject = value } }
}

for (const kind of ['filaments', 'goals']) {
  test(`${kind}: erro de cota atualiza resumo e mostra mensagem compreensivel`, async () => {
    const state = setup(kind); state.setReject(true)
    await state.page.save()
    assert.deepEqual(state.calls, [['create', kind], ['limit-error']])
    assert.match(state.notifications[0][0], /limite.*FREE/i)
  })
  test(`${kind}: edicao existente permanece disponivel`, async () => {
    const state = setup(kind, true)
    await state.page.save()
    assert.deepEqual(state.calls, [['update', kind]])
  })
}

test('salvar e adicionar outro filamento atualiza uso do plano', async () => {
  const state = setup('filaments')
  await state.page.save(true)
  assert.deepEqual(state.calls, [['create', 'filaments'], ['refresh', true]])
})

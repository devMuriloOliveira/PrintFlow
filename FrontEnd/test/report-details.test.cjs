const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

function historyPage() {
  const source = fs.readFileSync(path.join(__dirname, '../app/components/relatorios/RelatorioHistorico.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const code = ts.transpileModule(source + '\nglobalThis.page = { load, history, search, page, changesFor, resourceName, historyLoading };', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = [], emitted = []
  const context = { ...vue, Date, defineProps: () => ({ periodStart: '2026-01-01', periodEnd: '2026-12-31' }), defineEmits: () => (...args) => emitted.push(args),
    useAppData: () => ({ products: vue.ref([]), filaments: vue.ref([]), printers: vue.ref([]), marketplaces: vue.ref([]), listFinancialHistory: options => new Promise((resolve, reject) => calls.push({ options, resolve, reject })) }),
    watch: () => {}, onBeforeUnmount: () => {}, formatCurrency: String, formatNumber: String }
  vm.runInNewContext(code, context)
  return { page: context.page, calls, emitted }
}

test('histórico busca no servidor e compara snapshot anterior fornecido, mesmo fora da página', async () => {
  const { page, calls } = historyPage()
  page.search.value = 'vaso'
  const loading = page.load(true)
  assert.equal(calls[0].options.search, 'vaso')
  calls[0].resolve({ total: 1, items: [{ id: '2', resource: 'products', resourceId: '1', resourceName: 'Vaso', snapshot: { cost: 15 }, previousSnapshot: { cost: 10 } }] })
  await loading
  assert.equal(page.resourceName(page.history.value[0]), 'Vaso')
  assert.equal(page.changesFor(page.history.value[0])[0].previous, '10')
})

test('resposta antiga não substitui a busca mais recente', async () => {
  const { page, calls } = historyPage()
  page.search.value = 'antiga'; const old = page.load(true)
  page.search.value = 'nova'; const latest = page.load(true)
  calls[1].resolve({ total: 1, items: [{ id: 'new' }] }); await latest
  calls[0].resolve({ total: 1, items: [{ id: 'old' }] }); await old
  assert.equal(page.history.value[0].id, 'new')
  assert.equal(page.historyLoading.value, false)
})

test('histórico mantém a busca aplicada ao paginar enquanto há texto não enviado', async () => {
  const { page, calls } = historyPage()
  page.search.value = 'vaso'
  const first = page.load(true)
  calls[0].resolve({ total: 120, items: [{ id: '1' }] }); await first
  page.search.value = 'outro'
  page.page.value = 1
  const next = page.load()
  assert.equal(calls[1].options.search, 'vaso')
  assert.equal(calls[1].options.offset, 100)
  calls[1].resolve({ total: 120, items: [{ id: '101' }] }); await next
})

test('estoque mantém a busca aplicada ao paginar enquanto há texto não enviado', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/components/relatorios/RelatorioEstoque.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const code = ts.transpileModule(source + '\nglobalThis.page = { load, search, page };', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = []
  const context = { ...vue, defineProps: () => ({ periodStart: '2026-01-01', periodEnd: '2026-12-31' }), defineEmits: () => () => {},
    useAppData: () => ({ loadInventoryOverview: options => new Promise(resolve => calls.push({ options, resolve })) }),
    watch: () => {}, onBeforeUnmount: () => {} }
  vm.runInNewContext(code, context)
  const page = context.page
  page.search.value = 'PLA'
  const first = page.load(true)
  calls[0].resolve({ total: 120, movements: [{ id: '1' }] }); await first
  page.search.value = 'ABS'
  page.page.value = 1
  const next = page.load()
  assert.equal(calls[1].options.search, 'PLA')
  assert.equal(calls[1].options.offset, 100)
  calls[1].resolve({ total: 120, movements: [{ id: '101' }] }); await next
})

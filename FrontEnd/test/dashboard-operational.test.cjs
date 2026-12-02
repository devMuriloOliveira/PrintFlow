const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { parse, compileScript } = require('@vue/compiler-sfc')
const { compile } = require('@vue/compiler-dom')
const { renderToString } = require('@vue/server-renderer')

function dashboard() {
  const source = fs.readFileSync(path.join(__dirname, '../app/pages/index.vue'), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const code = ts.transpileModule(source + '\nglobalThis.page = { loadSummary, summary, lastUpdated, loadError, refreshing, printerCondition, operationalAlerts };', { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = []
  const context = {
    ...vue, Date, setInterval, clearInterval,
    onMounted: () => {}, onBeforeUnmount: () => {},
    useAppData: () => ({ loadDashboardSummary: period => new Promise((resolve, reject) => calls.push({ period, resolve, reject })), setOnboardingPrinterMode: async () => {} }),
    useOperationalNotifications: () => ({ unreadCount: vue.ref(0) }), useUi: () => ({ notify: () => {} }),
    emptyDashboardSummary: () => ({ lowStockItems: [], goals: [], queuePrinters: [], orderStages: {}, offlinePrinters: [], maintenancePrinters: [], overdueOrders: [], pendingOrders: [], integrationErrors: [], onboarding: {} }),
    formatNumber: String
  }
  vm.runInNewContext(code, context)
  return { page: context.page, calls }
}

test('atualizacao preserva ultimo resultado e informa falha, depois aceita recuperacao', async () => {
  const { page, calls } = dashboard()
  const first = page.loadSummary()
  const period = calls[0].period
  calls[0].resolve({ period: { ...period, month: period.months[0] }, lowStockItems: [], goals: [], queuePrinters: [] })
  await first
  assert.ok(page.lastUpdated.value)
  const saved = page.summary.value
  const refresh = page.loadSummary(true)
  assert.equal(page.refreshing.value, true)
  calls[1].reject(new Error('offline'))
  await refresh
  assert.equal(page.summary.value, saved)
  assert.equal(page.loadError.value, 'offline')
  const retry = page.loadSummary(true)
  calls[2].resolve({ period: { ...period, month: period.months[0] }, lowStockItems: [], goals: [], queuePrinters: [] })
  await retry
  assert.equal(page.loadError.value, '')
  assert.equal(page.refreshing.value, false)
})

test('fila distingue estado cadastrado e nao declara impressora offline como livre', () => {
  const { page } = dashboard()
  assert.equal(page.printerCondition({ status: 'Disponível', agentStatus: 'offline', activeJob: null }), 'Offline')
  assert.equal(page.printerCondition({ status: 'Manutenção', activeJob: null }), 'Em manutenção')
  assert.equal(page.printerCondition({ status: 'Disponível', activeJob: null }), 'Sem trabalho ativo registrado')
})

test('indicadores sem serie temporal nao exibem a minisserie ficticia padrao', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/pages/index.vue'), 'utf8')
  const metrics = source.match(/<MetricCard\b[^>]*\/>/g)
  assert.equal(metrics.length, 5)
  const metricSource = fs.readFileSync(path.join(__dirname, '../app/components/MetricCard.vue'), 'utf8')
  const { descriptor } = parse(metricSource)
  const script = compileScript(descriptor, { id: 'metric-test', inlineTemplate: true })
  const code = ts.transpileModule(script.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const componentContext = { require, exports: {} }
  vm.runInNewContext(code, componentContext)
  const render = new Function('Vue', compile(`<div>${metrics.join('')}</div>`, { prefixIdentifiers: true }).code)(vue)
  const app = vue.createSSRApp({
    render,
    setup: () => ({
      totals: { revenue: 6000, expenseTotal: 1000, profit: 5000, margin: 80, orderCount: 10, ticket: 600 },
      monthlyRevenue: [1, 2, 3], periodLabel: 'Dezembro de 2026',
      formatCurrency: String, formatNumber: String, percent: String
    })
  })
  app.component('MetricCard', componentContext.exports.default)
  app.component('UiIcon', { render: () => vue.h('span') })
  app.component('MiniLine', { props: ['points'], setup: props => () => vue.h('svg', { class: 'metric-sparkline', 'data-points': JSON.stringify(props.points) }) })
  const html = await renderToString(app)
  assert.equal((html.match(/class="metric-card /g) || []).length, 5)
  assert.equal((html.match(/class="metric-sparkline"/g) || []).length, 1)
  assert.match(html, /data-points="\[1,2,3\]"/)
})

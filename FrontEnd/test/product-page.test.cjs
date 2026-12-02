const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { renderToString } = require('vue/server-renderer')

const source = fs.readFileSync(path.join(__dirname, '../app/pages/produtos/index.vue'), 'utf8')
const template = source.match(/<template>([\s\S]*?)<\/template>\s*<style/)[1]
const product = { id: 'product-1', name: 'Produto anterior', sku: 'SKU-1', category: 'Decoração', status: 'Ativo', price: 50, cost: 20, margin: 60, updatedAt: '2026-12-01' }

function productPage({ pending = false, error = '', products = [product] } = {}) {
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const state = { products: vue.ref(products), pending: vue.ref(pending), error: vue.ref(error) }
  const reloads = []
  const buttons = []
  const context = {
    ...vue,
    onMounted: () => {},
    useAppData: () => ({ ...state, deleteItem: async () => [], refreshAppData: force => reloads.push(force) }),
    useBusinessMetrics: () => ({ activeProducts: vue.ref(1), averagePrice: vue.ref(50), averageCost: vue.ref(20), averageProductMargin: vue.ref(60), percent: value => `${value}%` }),
    useUi: () => ({ notify: () => {} }),
    useRouter: () => ({}),
    useSubscriptionAccess: () => ({ isLimitReached: () => false }),
    formatNumber: value => String(value),
    formatCurrency: value => `R$ ${value}`
  }
  const bindings = [...script.matchAll(/^(?:const|let)\s+(\w+)\s*=/gm)].map(match => match[1])
  const exposed = [...bindings, 'products', 'pending', 'error', 'refreshAppData', 'formatNumber', 'formatCurrency']
  const code = ts.transpileModule(script + `\nglobalThis.page = { ${exposed.join(', ')} };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  vm.runInNewContext(code, context)
  const collectButtons = nodes => {
    for (const node of nodes || []) {
      if (node.type === 'button') buttons.push(node)
      if (Array.isArray(node.children)) collectButtons(node.children)
    }
  }
  const slots = { setup: (_, { slots }) => () => {
    const children = [slots.default?.(), slots.actions?.()].flat().filter(Boolean)
    collectButtons(children)
    return vue.h('section', children)
  } }
  const component = {
    setup: () => context.page,
    template,
    components: {
      PageHeader: slots, PanelCard: slots, NuxtLink: slots,
      PlanLimitNotice: { render: () => null },
      UiIcon: { render: () => null }, ProductThumb: { render: () => null },
      MetricCard: { props: ['label', 'value'], template: '<article>{{ label }}: {{ value }}</article>' },
      LineChart: { template: '<div>Comparação dos grupos</div>' }
    }
  }
  return { state, page: context.page, reloads, buttons, render: () => renderToString(vue.createSSRApp(component)) }
}

test('carregamento oculta catálogo e indicadores anteriores em vez de apresentar lista vazia', async () => {
  const page = productPage({ pending: true })
  const html = await page.render()
  assert.match(html, /Carregando produtos/)
  assert.doesNotMatch(html, /Produto anterior|Preço Médio|Nenhum produto encontrado/)
})

test('falha de carregamento oculta dados antigos e oferece nova tentativa', async () => {
  const page = productPage({ error: 'Falha da API' })
  const html = await page.render()
  assert.match(html, /Não foi possível carregar os produtos/)
  assert.match(html, /Tentar novamente/)
  assert.doesNotMatch(html, /Produto anterior|Preço Médio|Nenhum produto encontrado/)
  page.buttons.find(button => button.children === 'Tentar novamente').props.onClick()
  assert.deepEqual(page.reloads, [true])
})

test('catálogo vazio só aparece após carga sem erro', async () => {
  const html = await productPage({ products: [] }).render()
  assert.match(html, /Nenhum produto encontrado/)
  assert.match(html, /Sem produtos com data para agrupar/)
  assert.doesNotMatch(html, /Comparação dos grupos|Carregando produtos|Não foi possível carregar/)
})

test('comparação usa valores atuais agrupados pela atualização e declara a fonte sem prometer evolução', async () => {
  const page = productPage({ products: [product, { ...product, id: 'product-2', sku: 'SKU-2', price: 100, createdAt: '2026-10-02', updatedAt: '2026-12-04' }] })
  page.page.selectedMetric.value = 'price'
  assert.deepEqual(Array.from(page.page.detailedChart.value.values), [75])
  const html = await page.render()
  assert.match(html, /Preço médio atual por atualização/)
  assert.match(html, /última atualização de cada produto/)
  assert.match(html, /não representa um histórico de alterações/)
  assert.match(html, /Por semana/)
  assert.doesNotMatch(html, /Evolução|Evolucao/)
})

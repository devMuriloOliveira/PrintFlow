const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const vue = require('vue')
const { compile } = require('@vue/compiler-dom')
const { renderToString } = require('@vue/server-renderer')

const source = fs.readFileSync(path.join(__dirname, '../app/pages/relatorios/index.vue'), 'utf8')
const start = source.indexOf('<div class="report-export">')
const end = source.indexOf('</div>', start) + '</div>'.length
const template = source.slice(start, end)
const render = vm.runInNewContext(`(function () { ${compile(template).code} })()`, { Vue: vue })

async function controls(locked, role) {
  const context = { exportLocked: locked, auth: { user: { value: { role } } }, subscription: { upgradePath: '/perfil?upgrade=1' }, exporting: false, invalidPeriod: false, reportLoading: false, showCommercialFilters: true, reportError: '', detailReady: true, exportFormat: 'csv', exportReport: () => {} }
  const app = vue.createSSRApp({ render: () => render(context, []) })
  app.component('NuxtLink', { props: ['to'], template: '<a :href="to"><slot /></a>' })
  app.component('UiIcon', { template: '<span />' })
  return renderToString(app)
}

test('FREE recebe orientacao conforme funcao e PRO mantem exportacao', async () => {
  const owner = await controls(true, 'owner')
  const member = await controls(true, 'usuario')
  const pro = await controls(false, 'owner')
  assert.match(owner, /Exportação no PRO/)
  assert.match(owner, /\/perfil\?upgrade=1/)
  assert.match(member, /Peça ao responsável/)
  assert.doesNotMatch(member, /<button/)
  assert.match(pro, /Exportar relatório/)
})

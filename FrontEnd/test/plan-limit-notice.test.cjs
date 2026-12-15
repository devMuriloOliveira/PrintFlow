const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const vue = require('vue')
const { compile } = require('@vue/compiler-dom')
const { renderToString } = require('@vue/server-renderer')

const source = fs.readFileSync(path.join(__dirname, '../app/components/PlanLimitNotice.vue'), 'utf8')
const template = source.match(/<template>([\s\S]*?)<\/template>/)[1]
const render = vm.runInNewContext(`(function () { ${compile(template).code} })()`, { Vue: vue })

async function renderNotice(role) {
  const context = { visible: true, reached: true, label: 'metas', usage: { used: 1, limit: 1 }, remainingText: 'Metas existentes permanecem disponíveis.', subscription: { upgradePath: '/perfil?upgrade=1' }, auth: { user: { value: { role } } } }
  const app = vue.createSSRApp({ render: () => render(context, []) })
  app.component('NuxtLink', { props: ['to'], template: '<a :href="to"><slot /></a>' })
  app.component('UiIcon', { template: '<span />' })
  return renderToString(app)
}

test('owner recebe acesso ao PRO; demais usuarios recebem orientacao ao responsavel', async () => {
  const owner = await renderNotice('owner')
  const member = await renderNotice('usuario')
  assert.match(owner, /Conhecer o PRO/)
  assert.match(owner, /\/perfil\?upgrade=1/)
  assert.doesNotMatch(member, /Conhecer o PRO/)
  assert.match(member, /Peça ao responsável/)
})

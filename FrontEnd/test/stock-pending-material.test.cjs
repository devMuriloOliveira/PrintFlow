const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')

const source = fs.readFileSync(path.join(__dirname, '../app/pages/estoque/index.vue'), 'utf8')

function stockPage(listPendingProductionMaterial) {
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const code = ts.transpileModule(script + '\nglobalThis.page = { refresh, pendingMaterialError, pendingProductionMaterial, inventory };', {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = {
    ...vue,
    onMounted: () => {},
    useRoute: () => ({ query: { secao: 'visao' } }),
    useUi: () => ({ notify: () => {} }),
    useAppData: () => ({
      filaments: vue.ref([]),
      refreshAppData: async () => {},
      loadInventoryOverview: async () => ({ products: [{ id: 'one' }], movements: [] }),
      listPendingProductionMaterial
    })
  }
  vm.runInNewContext(code, context)
  return context.page
}

test('falha na consulta de consumos pendentes permanece visível sem apagar estoque carregado', async () => {
  let shouldFail = true
  const page = stockPage(async () => {
    if (shouldFail) throw new Error('consulta indisponível')
    return [{ printJobId: 'job-1' }]
  })

  await page.refresh()
  assert.equal(page.pendingMaterialError.value, 'consulta indisponível')
  assert.equal(page.inventory.value.products.length, 1)
  assert.equal(page.pendingProductionMaterial.value.length, 0)

  shouldFail = false
  await page.refresh()
  assert.equal(page.pendingMaterialError.value, '')
  assert.equal(page.pendingProductionMaterial.value[0].printJobId, 'job-1')
  assert.match(source, /v-if="pendingMaterialError"[^>]*role="alert"/)
})

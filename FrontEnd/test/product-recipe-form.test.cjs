const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const page = fs.readFileSync(path.join(__dirname, '../app/pages/produtos/novo/index.vue'), 'utf8')

function hydrate(product) {
  const settingsStart = page.indexOf('const hasStoredRecipeSettings =')
  const settingsEnd = page.indexOf('\nconst selectedPrinter', settingsStart)
  const start = page.indexOf('const hydrateForm =')
  const end = page.indexOf('\nwatch([products, editingId]', start)
  assert.ok(settingsStart >= 0 && settingsEnd > settingsStart, 'stored recipe helper boundaries are present')
  assert.ok(start >= 0 && end > start, 'hydrateForm boundaries are present')
  const functionSource = `${page.slice(settingsStart, settingsEnd)}\n${page.slice(start, end)}`
  const code = ts.transpileModule(`${functionSource}\nglobalThis.hydrate = hydrateForm`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = {
    form: {},
    splitTime: () => ({ hours: 0, minutes: 0 }),
    printers: { value: [] },
    filaments: { value: [] },
    recipeEnabled: { value: false },
    recipeOrigin: { value: null },
    manuallyEditedRecipeFields: { value: new Set() }
  }
  vm.runInNewContext(code, context)
  context.hydrate(product)
  return { ...context.form, recipeEnabled: context.recipeEnabled.value, recipeOrigin: context.recipeOrigin.value }
}

function enableRecipeWithoutFile() {
  const start = page.indexOf('const clearUnknownRecipeValues =')
  const end = page.indexOf('\nconst hydrateForm', start)
  assert.ok(start >= 0 && end > start, 'enableRecipe boundaries are present')
  const functionSource = page.slice(start, end)
  const code = ts.transpileModule(`${functionSource}\nglobalThis.enable = enableRecipe`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = {
    form: { layer: 0.2, infill: 15, nozzleMm: 0.4, bedTemperature: 60, nozzleTemperature: 205, support: false, scalePercent: 100, allowedMaterials: 'PLA', validationStatus: 'needs_validation', validationMessage: '' },
    recipeEnabled: { value: false },
    hasPrintRecipe: { value: false }
  }
  vm.runInNewContext(code, context)
  context.enable()
  return context
}

function validateProduct(form, { recipeEnabled = true, hasPrintRecipe = false } = {}) {
  const start = page.indexOf('const validate =')
  const end = page.indexOf('\nconst save', start)
  assert.ok(start >= 0 && end > start, 'validate boundaries are present')
  const functionSource = page.slice(start, end)
  const code = ts.transpileModule(`${functionSource}\nglobalThis.validateProduct = validate`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = {
    form,
    errors: {},
    recipeEnabled: { value: recipeEnabled },
    hasPrintRecipe: { value: hasPrintRecipe },
    selectedPrinter: { value: null },
    allowedPrintFileFormats: new Set(['3mf', 'gcode', 'bgcode']),
    parseDimensions: () => null
  }
  vm.runInNewContext(code, context)
  return { valid: context.validateProduct(), errors: context.errors }
}

function hasRecipeDataForSave(form, { recipeEnabled = true, hasPrintRecipe = false } = {}) {
  const start = page.indexOf('const hasRecipeDataForSave =')
  const end = page.indexOf('\nconst selectedPrinter', start)
  assert.ok(start >= 0 && end > start, 'recipe save predicate boundaries are present')
  const functionSource = page.slice(start, end)
  const code = ts.transpileModule(`${functionSource}\nglobalThis.hasRecipeData = hasRecipeDataForSave`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = { form, recipeEnabled: { value: recipeEnabled }, hasPrintRecipe: { value: hasPrintRecipe } }
  vm.runInNewContext(code, context)
  return context.hasRecipeData()
}

function buildRecipePayload(form, saveRecipe, allowedMaterials = [], origin = null) {
  const start = page.indexOf('const buildRecipePayload =')
  const end = page.indexOf('\nconst selectedPrinter', start)
  assert.ok(start >= 0 && end > start, 'recipe payload builder boundaries are present')
  const functionSource = page.slice(start, end)
  const code = ts.transpileModule(`${functionSource}\nglobalThis.buildRecipePayload = buildRecipePayload`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = { form }
  vm.runInNewContext(code, context)
  return context.buildRecipePayload(saveRecipe, allowedMaterials, origin)
}

function recipeOriginHelpers() {
  const start = page.indexOf('const recipeFieldHasValue =')
  const end = page.indexOf('\nconst selectedPrinter', start)
  assert.ok(start >= 0 && end > start, 'recipe origin helper boundaries are present')
  const functionSource = page.slice(start, end)
  const code = ts.transpileModule(`${functionSource}\nglobalThis.recipeFieldOrigin = recipeFieldOrigin; globalThis.buildRecipeOrigin = buildRecipeOrigin`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = {}
  vm.runInNewContext(code, context)
  return context
}

function recipeFieldOrigin(field, value, origin, fileHash, hasFile, editedManually = false) {
  return recipeOriginHelpers().recipeFieldOrigin(field, value, origin, fileHash, hasFile, editedManually)
}

test('hidrata vazios do relatório Orca sem preencher defaults de receita', () => {
  const form = hydrate({
    printFileFormat: '3mf',
    printFileName: 'project.3mf',
    validationMessage: 'Revisar a receita antes de validar.',
    layer: 0.2,
    printProfile: { layerHeightMm: 0.2 },
    compatibility: { materials: ['PLA'] }
  })

  assert.equal(form.layer, 0.2)
  assert.equal(form.infill, '')
  assert.equal(form.nozzleMm, '')
  assert.equal(form.bedTemperature, '')
  assert.equal(form.nozzleTemperature, '')
  assert.equal(form.support, null)
  assert.match(page, /form\.support == null \? \{\} : \{ support: form\.support \}/)
})

test('trata zeros de camada e infill como sentinela vazia para arquivo 3MF', () => {
  const form = hydrate({
    printFileFormat: '3mf',
    printFileName: 'project.3mf',
    layer: 0,
    infill: 0,
    printProfile: { nozzleTemperature: 0, bedTemperature: 0 },
    compatibility: { nozzleMm: 0 }
  })

  assert.equal(form.layer, '')
  assert.equal(form.infill, '')
  assert.equal(form.nozzleMm, '')
  assert.equal(form.bedTemperature, '')
  assert.equal(form.nozzleTemperature, '')
  assert.equal(form.support, null)
})

test('usa valor positivo do perfil quando a coluna 3MF contém sentinela zero', () => {
  const form = hydrate({
    printFileFormat: '3mf',
    printFileName: 'project.3mf',
    layer: 0,
    infill: 0,
    printProfile: { layerHeightMm: 0.24, infillPercent: 20 }
  })

  assert.equal(form.layer, 0.24)
  assert.equal(form.infill, 20)
})

test('mantém defaults de cadastro existentes para produto sem relatório Orca', () => {
  const form = hydrate({ printFileFormat: 'gcode' })

  assert.equal(form.layer, 0.2)
  assert.equal(form.infill, 15)
  assert.equal(form.nozzleMm, 0.4)
  assert.equal(form.bedTemperature, 60)
  assert.equal(form.nozzleTemperature, 205)
})

test('inicia receita manual sem arquivo com parâmetros desconhecidos, não defaults', () => {
  const context = enableRecipeWithoutFile()

  assert.equal(context.recipeEnabled.value, true)
  assert.equal(context.form.layer, '')
  assert.equal(context.form.infill, '')
  assert.equal(context.form.nozzleMm, '')
  assert.equal(context.form.bedTemperature, '')
  assert.equal(context.form.nozzleTemperature, '')
  assert.equal(context.form.support, null)
  assert.equal(context.form.scalePercent, '')
  assert.equal(context.form.allowedMaterials, '')
  assert.equal(context.form.validationStatus, 'needs_validation')
  assert.match(context.form.validationMessage, /sem arquivo/i)
})

test('identifica como manual e não informado os campos de receita sem arquivo', () => {
  assert.equal(recipeFieldOrigin('layerHeightMm', 0.24, null, '', false), 'Informado manualmente')
  assert.equal(recipeFieldOrigin('support', false, null, '', false), 'Informado manualmente')
  assert.equal(recipeFieldOrigin('infillPercent', '', null, '', false), 'Não informado')
})

test('distingue valor do arquivo, ajuste manual, campo ausente e origem legada desconhecida', () => {
  const origin = {
    fileHash: 'abc123',
    format: '3mf',
    extracted: { layerHeightMm: 0.2, support: false },
    manualFields: []
  }
  assert.equal(recipeFieldOrigin('layerHeightMm', 0.2, origin, 'abc123', true), 'Valor do arquivo')
  assert.equal(recipeFieldOrigin('layerHeightMm', 0.24, origin, 'abc123', true), 'Alterado manualmente')
  assert.equal(recipeFieldOrigin('infillPercent', 15, origin, 'abc123', true), 'Origem não registrada')
  assert.equal(recipeFieldOrigin('layerHeightMm', 0.2, null, 'old-hash', true), 'Origem não registrada')
  assert.equal(recipeFieldOrigin('layerHeightMm', 0.2, origin, 'new-hash', true), 'Origem não registrada')
})

test('persiste origem manual sem arquivo e preserva snapshot somente para o mesmo hash', () => {
  const helpers = recipeOriginHelpers()
  const manual = helpers.buildRecipeOrigin(null, {
    dimensions: '', layer: 0.24, infill: '', nozzleMm: '', nozzleTemperature: '',
    bedTemperature: '', support: null, scalePercent: '', allowedMaterials: ''
  }, false, '', [])
  assert.deepEqual(JSON.parse(JSON.stringify(manual)), {
    fileHash: '', format: '', extracted: {}, manualFields: ['layerHeightMm']
  })

  const fileOrigin = {
    fileHash: 'abc123', format: '3mf',
    extracted: { layerHeightMm: 0.2, infillPercent: 15 }, manualFields: []
  }
  const updated = helpers.buildRecipeOrigin(fileOrigin, {
    dimensions: '', layer: 0.24, infill: 15, nozzleMm: '', nozzleTemperature: '',
    bedTemperature: '', support: null, scalePercent: '', allowedMaterials: ''
  }, true, 'abc123', ['layerHeightMm'])
  assert.deepEqual(JSON.parse(JSON.stringify(updated)), {
    fileHash: 'abc123', format: '3mf',
    extracted: { layerHeightMm: 0.2, infillPercent: 15 }, manualFields: ['layerHeightMm']
  })

  const payload = buildRecipePayload({
    layer: 0.24, infill: '', nozzleMm: '', nozzleTemperature: '', bedTemperature: '',
    support: null, scalePercent: '', dimensions: '', printFileName: '', printFileFormat: '',
    printFileHash: '', printFileSizeBytes: 0, printFileStorageKey: '',
    validationStatus: 'needs_validation', validationMessage: 'Sem arquivo.'
  }, true, [], manual)
  assert.deepEqual(JSON.parse(JSON.stringify(payload.printProfile.recipeOrigin)), JSON.parse(JSON.stringify(manual)))
})

test('não persiste receita vazia, mas preserva parâmetros manuais ou arquivo selecionado', () => {
  const emptyForm = {
    dimensions: '', layer: '', infill: '', nozzleMm: '', bedTemperature: '', nozzleTemperature: '', support: null
  }
  assert.equal(hasRecipeDataForSave(emptyForm), false)
  assert.equal(hasRecipeDataForSave({ ...emptyForm, layer: 0.2 }), true)
  assert.equal(hasRecipeDataForSave({ ...emptyForm, allowedMaterials: 'PETG' }), true)
  assert.equal(hasRecipeDataForSave(emptyForm, { hasPrintRecipe: true }), true)
})

test('material compatível escolhido sozinho é manual e não presume PLA', () => {
  const form = {
    dimensions: '', layer: '', infill: '', nozzleMm: '', bedTemperature: '',
    nozzleTemperature: '', support: null, scalePercent: '', allowedMaterials: 'PETG'
  }
  assert.equal(recipeFieldOrigin('materials', form.allowedMaterials, null, '', false), 'Informado manualmente')
  const payload = buildRecipePayload({ ...form, printFileName: '', printFileFormat: '' }, true, ['PETG'])
  assert.deepEqual(JSON.parse(JSON.stringify(payload.compatibility)), { materials: ['PETG'] })
})

test('serializa receita manual parcial apenas com os valores informados', () => {
  const payload = buildRecipePayload({
    layer: 0.24, infill: '', nozzleMm: 0.4, nozzleTemperature: '', bedTemperature: '',
    support: false, scalePercent: 100, dimensions: '', printFileName: '', printFileFormat: '',
    printFileHash: '', printFileSizeBytes: 0, printFileStorageKey: '',
    validationStatus: 'needs_validation', validationMessage: 'Sem arquivo.'
  }, true, [])

  assert.equal(payload.layer, 0.24)
  assert.equal(payload.infill, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(payload.printProfile)), { layerHeightMm: 0.24, support: false })
  assert.deepEqual(JSON.parse(JSON.stringify(payload.compatibility)), { materials: [], nozzleMm: 0.4 })
  assert.equal(payload.validationStatus, 'needs_validation')
})

test('preserva receita manual parcial sem arquivo no ciclo salvar e reabrir', () => {
  const values = {
    layer: 0.28, infill: '', nozzleMm: '', nozzleTemperature: '', bedTemperature: '',
    support: null, scalePercent: '', dimensions: '', printFileName: '', printFileFormat: '',
    printFileHash: '', printFileSizeBytes: 0, printFileStorageKey: '',
    validationStatus: 'needs_validation', validationMessage: 'Sem arquivo.'
  }
  const manualOrigin = recipeOriginHelpers().buildRecipeOrigin(null, values, false, '', [])
  const firstPayload = buildRecipePayload(values, true, [], manualOrigin)

  const reopened = hydrate(firstPayload)
  assert.equal(reopened.recipeEnabled, true)
  assert.equal(reopened.layer, 0.28)
  assert.equal(reopened.infill, '')
  assert.equal(reopened.nozzleMm, '')
  assert.equal(reopened.nozzleTemperature, '')
  assert.equal(reopened.bedTemperature, '')
  assert.equal(reopened.support, null)
  assert.equal(reopened.scalePercent, '')
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.recipeOrigin.manualFields)), ['layerHeightMm'])

  const secondOrigin = recipeOriginHelpers().buildRecipeOrigin(reopened.recipeOrigin, reopened, false, '', [])
  const secondPayload = buildRecipePayload(reopened, hasRecipeDataForSave(reopened), [], secondOrigin)
  assert.equal(secondPayload.printProfile.layerHeightMm, 0.28)
  assert.deepEqual(JSON.parse(JSON.stringify(secondPayload.printProfile.recipeOrigin.manualFields)), ['layerHeightMm'])
  assert.deepEqual(JSON.parse(JSON.stringify(secondPayload.compatibility)), { materials: [] })
})

test('trata escala manual nao neutra sem arquivo como receita e preserva seu valor', () => {
  const form = {
    layer: '', infill: '', nozzleMm: '', nozzleTemperature: '', bedTemperature: '',
    support: null, scalePercent: 125, dimensions: '', printFileName: '', printFileFormat: '',
    printFileHash: '', printFileSizeBytes: 0, printFileStorageKey: '',
    validationStatus: 'needs_validation', validationMessage: 'Sem arquivo.'
  }

  assert.equal(hasRecipeDataForSave(form), true)
  const payload = buildRecipePayload(form, true, [])
  assert.deepEqual(JSON.parse(JSON.stringify(payload.printProfile)), { scalePercent: 125 })
  const reopened = hydrate(payload)
  assert.equal(reopened.recipeEnabled, true)
  assert.equal(reopened.scalePercent, 125)
  assert.equal(reopened.layer, '')
  assert.equal(reopened.support, null)
})

test('serializa novo 3MF sem inventar parâmetros antes da extração', () => {
  const payload = buildRecipePayload({
    layer: '', infill: '', nozzleMm: '', nozzleTemperature: '', bedTemperature: '',
    support: null, scalePercent: 100, dimensions: '', printFileName: 'project.3mf', printFileFormat: '3mf',
    printFileHash: '', printFileSizeBytes: 10, printFileStorageKey: '',
    validationStatus: 'needs_validation', validationMessage: 'Arquivo selecionado.'
  }, true, [])

  assert.equal(payload.layer, 0)
  assert.equal(payload.infill, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(payload.printProfile)), {})
  assert.deepEqual(JSON.parse(JSON.stringify(payload.compatibility)), { materials: [] })
  assert.equal(payload.printFileName, 'project.3mf')
})

test('serializa cadastro sem receita sem guardar parâmetros padrão', () => {
  const payload = buildRecipePayload({
    layer: '', infill: '', nozzleMm: '', nozzleTemperature: '', bedTemperature: '',
    support: null, scalePercent: 100, dimensions: '', printFileName: '', printFileFormat: '',
    printFileHash: '', printFileSizeBytes: 0, printFileStorageKey: '',
    validationStatus: 'needs_validation', validationMessage: ''
  }, false, [])

  assert.equal(payload.layer, 0)
  assert.equal(payload.infill, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(payload.printProfile)), {})
  assert.deepEqual(JSON.parse(JSON.stringify(payload.compatibility)), {})
})

test('reativa parâmetros manuais existentes mesmo sem arquivo nem dimensões', () => {
  const result = hydrate({
    layer: 0,
    infill: 0,
    printProfile: { layerHeightMm: 0.28, infillPercent: 20, nozzleTemperature: 215, support: false },
    compatibility: { nozzleMm: 0.6 }
  })

  assert.equal(result.recipeEnabled, true)
  assert.equal(result.layer, 0.28)
  assert.equal(result.infill, 20)
  assert.equal(result.nozzleMm, 0.6)
  assert.equal(result.nozzleTemperature, 215)
  assert.equal(result.support, false)
})

test('permite salvar receita manual pendente e arquivo novo sem parâmetros antes da extração', () => {
  const emptyPendingForm = {
    name: 'Produto', sku: 'P-1', price: 100, weight: 0, dimensions: '', printFileName: '',
    printFileFormat: '', printFileHash: '', validationStatus: 'needs_validation',
    layer: '', infill: '', nozzleMm: '',
  }
  assert.equal(validateProduct(emptyPendingForm).valid, true)

  const newFilePendingForm = {
    ...emptyPendingForm,
    printFileName: 'project.3mf',
    printFileFormat: '3mf'
  }
  assert.equal(validateProduct(newFilePendingForm, { hasPrintRecipe: true }).valid, true)
})

test('impede validar receita sem arquivo, mesmo com parâmetros manuais', () => {
  const form = {
    name: 'Produto', sku: 'P-1', price: 100, weight: 0, dimensions: '10 x 10 x 10',
    printFileName: '', printFileFormat: '', printFileHash: '', validationStatus: 'validated',
    layer: 0.2, infill: 15, nozzleMm: 0.4
  }

  const result = validateProduct(form)
  assert.equal(result.valid, false)
  assert.match(result.errors.validationStatus, /envie um arquivo/i)
})

test('preserva inventario e selecao de placa no cadastro e descarta inventario de outro arquivo', () => {
  const plates = [{ index: 1, name: 'Corpo' }, { index: 2, name: 'Tampa' }]
  const form = {
    layer: '', infill: '', nozzleMm: '', nozzleTemperature: '', bedTemperature: '', support: null, scalePercent: 100,
    dimensions: '', printFileName: 'project.3mf', printFileFormat: '3mf', printFileHash: 'hash-3mf',
    printFileSizeBytes: 10, printFileStorageKey: 'products/project.3mf', plateIndex: 2,
    plateOptions: plates, plateInventoryHash: 'hash-3mf', validationStatus: 'needs_validation', validationMessage: ''
  }
  const payload = buildRecipePayload(form, true, [])
  assert.deepEqual(JSON.parse(JSON.stringify(payload.printProfile.plateOptions)), plates)
  assert.equal(payload.printProfile.plateIndex, 2)
  assert.equal(payload.printProfile.plateInventoryHash, 'hash-3mf')

  const reopened = hydrate({ ...payload, printFileHash: 'hash-3mf' })
  assert.equal(reopened.plateIndex, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(reopened.plateOptions)), plates)

  const stale = hydrate({ ...payload, printFileHash: 'different-hash' })
  assert.equal(stale.plateIndex, '')
  assert.deepEqual(JSON.parse(JSON.stringify(stale.plateOptions)), [])
})

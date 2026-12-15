const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { compile } = require('@vue/compiler-dom')
const { renderToString } = require('@vue/server-renderer')

const page = fs.readFileSync(path.join(__dirname, '../app/components/impressoras/ImpressorasPage.vue'), 'utf8')

test('exclusao de impressora atualiza uso do plano apos a API confirmar', async () => {
  const source = page.slice(page.indexOf('const removePrinter ='), page.indexOf('const tokenHeaders ='))
  const code = ts.transpileModule(`${source}\nglobalThis.removePrinter = removePrinter`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const calls = []
  const context = { window: { confirm: () => true }, deleteItem: async (...args) => calls.push(args), subscription: { load: async force => calls.push(['load', force]) }, notify: () => {} }
  vm.runInNewContext(code, context)
  await context.removePrinter({ id: 'printer-1', name: 'Manual' })
  assert.deepEqual(calls, [['printers', 'printer-1'], ['load', true]])
})

async function confirmQuality({ enteredValue, quantity = 2 }) {
  const functions = page.slice(page.indexOf('const qualityApprovedFor ='), page.indexOf('const editPrinter ='))
  const code = ts.transpileModule(`${functions}\nglobalThis.confirm = approveQuality`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const state = { calls: [], notifications: [] }
  const context = {
    qualityApproved: enteredValue === undefined ? {} : { 'job-1': enteredValue },
    queueLoadingId: { value: '' },
    approveProductionOutput: async (...args) => state.calls.push(args),
    notify: (...args) => state.notifications.push(args)
  }
  vm.runInNewContext(code, context)
  await context.confirm({ id: 'job-1', quantity })
  return state
}

test('conferencia exige informar explicitamente as pecas boas antes de aprovar o lote', async () => {
  for (const enteredValue of [undefined, '']) {
    const state = await confirmQuality({ enteredValue })
    assert.deepEqual(state.calls, [])
    assert.match(state.notifications[0][0], /foram aprovadas antes de conferir/i)
  }
})

test('conferencia registra aprovadas e deriva refugadas do total do lote', async () => {
  for (const [enteredValue, expected] of [[0, ['job-1', 0, 2]], [1, ['job-1', 1, 1]], [2, ['job-1', 2, 0]]]) {
    const state = await confirmQuality({ enteredValue, quantity: 2 })
    assert.deepEqual(state.calls, [expected])
  }
})

test('prévia da fila calcula execuções completas e excedente do produto', () => {
  const source = page.slice(page.indexOf('const queueBatchPlan ='), page.indexOf('const selectedQueueBatch ='))
  const code = ts.transpileModule(`${source}\nglobalThis.plan = queueBatchPlan`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = {}
  vm.runInNewContext(code, context)
  assert.deepEqual({ ...context.plan({ costBreakdown: { unitsPerRun: 2 } }, 5) }, { unitsPerRun: 2, runs: 3, surplus: 1, invalidYield: false })
  assert.deepEqual({ ...context.plan({ costBreakdown: { batchQuantity: 3 } }, 6) }, { unitsPerRun: 3, runs: 2, surplus: 0, invalidYield: false })
  assert.deepEqual({ ...context.plan({}, 1) }, { unitsPerRun: 1, runs: 1, surplus: 0, invalidYield: false })
  assert.equal(context.plan({}, 101).runs, 101)
  assert.equal(context.plan({ costBreakdown: { unitsPerRun: 1200 } }, 1200).invalidYield, true)
  assert.equal(context.plan({ costBreakdown: { unitsPerRun: 1000.5 } }, 1).invalidYield, true)
})

test('estimativa da fila usa tempo da execução cadastrada uma vez e prioriza tempo do fatiador', () => {
  const functions = page.slice(page.indexOf('const durationSeconds ='), page.indexOf('const remainingSecondsForJob ='))
  const code = ts.transpileModule(`${functions}\nglobalThis.estimate = estimatedSecondsForJob`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const context = { productForJob: () => ({ time: '2h 30min', costBreakdown: { unitsPerRun: 4 } }) }
  vm.runInNewContext(code, context)
  assert.equal(context.estimate({ quantity: 4 }), 9000)
  assert.equal(context.estimate({ quantity: 1 }), 9000)
  assert.equal(context.estimate({ quantity: 4, estimatedPrintSeconds: 6000 }), 6000)
})

function buttonState(label, { status, startConfirmation, loading = false, readinessError = '' }) {
  const button = [...page.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
    .map(([tag]) => tag)
    .find(tag => tag.includes(`${label}</button>`))
  assert.ok(button, `Botão ${label} encontrado no template`)
  const expression = button.match(/:disabled="([^"]+)"/)?.[1]
  assert.ok(expression, `Estado desabilitado de ${label} encontrado`)
  const context = {
    job: { status, startConfirmation },
    queueLoadingId: loading ? 'outro-trabalho' : '',
    printReadinessError: () => readinessError
  }
  return {
    visible: vm.runInNewContext(button.match(/v-if="([^"]+)"/)?.[1] || 'true', context),
    disabled: vm.runInNewContext(expression, context)
  }
}

test('pedido aguardando confirmação pode ser liberado sem exigir prontidão para início', () => {
  assert.deepEqual(buttonState('Confirmar pedido', {
    status: 'awaiting_confirmation',
    readinessError: 'Somente itens pendentes podem ser iniciados.'
  }), { visible: true, disabled: false })
})

test('confirmação aguarda ação concorrente e início continua respeitando bloqueio', () => {
  assert.equal(buttonState('Confirmar pedido', { status: 'awaiting_confirmation', loading: true }).disabled, true)
  assert.deepEqual(buttonState('Iniciar impressão', { status: 'queued', readinessError: 'Receita inválida.' }), { visible: true, disabled: true })
})

async function startAgentPrint(result, commandStatus = 'completed') {
  const polling = page.slice(page.indexOf('const waitForCommandResult ='), page.indexOf('const assertAgentPrinterReady ='))
  const start = page.slice(page.indexOf('const startPrintJob ='), page.indexOf('const prepareGcodeForJob ='))
  const code = ts.transpileModule(`${polling}\n${start}\nglobalThis.start = startPrintJob`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  const printer = { id: 'printer-1', agentId: 'agent-1', agentPrinterId: 'device-1' }
  const notifications = []
  const requests = []
  let refreshed = false
  let statusRefreshed = false
  const context = {
    printers: { value: [printer] }, selected: { value: printer }, activePrintJob: { value: null },
    queueLoadingId: { value: '' }, config: { public: { apiBase: 'http://localhost:3333' } },
    jobNeedsGcodePreparation: () => false, printReadinessError: () => '',
    assertAgentPrinterReady: () => ({ id: 'agent-1' }), tokenHeaders: () => ({}),
    notify: (...args) => notifications.push(args),
    refreshPrinterData: async () => { refreshed = true },
    loadPrinterStatus: async () => { statusRefreshed = true },
    fetch: async (url, options) => {
      requests.push({ url, options })
      return { ok: true, json: async () => ({ command: options?.method === 'POST'
        ? { id: 'command-1' }
        : { status: commandStatus, result } }) }
    }
  }
  vm.runInNewContext(code, context)
  await context.start({ id: 'job-1', printerId: printer.id, status: 'queued' })
  assert.equal(context.queueLoadingId.value, '')
  assert.equal(requests[0].url, 'http://localhost:3333/api/agents/agent-1/printer-start')
  assert.deepEqual(JSON.parse(requests[0].options.body), { agentPrinterId: printer.agentPrinterId, printJobId: 'job-1' })
  assert.equal(requests[1].url, 'http://localhost:3333/api/agent-commands/command-1')
  return { notifications, refreshed, statusRefreshed }
}

test('envio sem confirmação avisa para conferir impressora antes de tentar novamente', async () => {
  const state = await startAgentPrint({ success: true, result: { started: false, startConfirmation: 'unconfirmed' } })
  assert.deepEqual(state.notifications, [[
    'Comando enviado pelo Agent, mas o início da impressão não foi confirmado. Verifique a impressora antes de tentar novamente.', 'info'
  ]])
  assert.equal(state.refreshed, true)
  assert.equal(state.statusRefreshed, true)
})

test('início confirmado e resultado legado preservam mensagem de sucesso e atualização', async () => {
  for (const result of [{ success: true }, { success: true, result: { started: true } }]) {
    const state = await startAgentPrint(result)
    assert.deepEqual(state.notifications, [['Impressão iniciada pelo Agent.']])
    assert.equal(state.refreshed, true)
    assert.equal(state.statusRefreshed, true)
  }
})

test('comando falho ou resultado sem sucesso informa erro sem anunciar início', async () => {
  for (const status of ['completed', 'failed']) {
    const state = await startAgentPrint({ success: false, error: 'A impressora recusou o comando.' }, status)
    assert.deepEqual(state.notifications, [['A impressora recusou o comando.', 'info']])
    assert.equal(state.refreshed, false)
    assert.equal(state.statusRefreshed, false)
  }
})

test('trabalho iniciando aguarda confirmação sem afirmar acompanhamento ou produção', async () => {
  const template = page.match(/<section class="production-focus">[\s\S]*?<\/section>/)[0]
  const render = new Function('Vue', compile(template, { prefixIdentifiers: true }).code)(vue)
  for (const status of ['starting', 'printing']) {
    const app = vue.createSSRApp({
      render,
      setup: () => ({
        activePrintJob: { status, title: 'Peça de teste', quantity: 1 },
        selectedLiveStatus: {}, selectedAgentPrinterId: '', queuedPrintJobs: [],
        productForJob: () => ({}), printJobStatusLabel: value => value
      })
    })
    app.component('UiIcon', { render: () => vue.h('span') })
    const html = await renderToString(app)
    if (status === 'starting') {
      assert.match(html, /Aguardando confirmação do início/)
      assert.doesNotMatch(html, /Em acompanhamento|Peça em produção/)
    } else {
      assert.match(html, /Em acompanhamento/)
      assert.match(html, /Peça em produção/)
    }
  }
})

test('inicio pendente não oferece confirmação ou remoção que libere nova tentativa', async () => {
  assert.doesNotMatch(page, /Confirmar início manualmente/)
  const cancel = page.slice(page.indexOf('const cancelPrintJob ='), page.indexOf('const retryJob ='))
  const code = ts.transpileModule(`${cancel}\nglobalThis.cancel = cancelPrintJob`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const requests = [], notifications = []
  const context = {
    queueLoadingId: { value: '' },
    window: { confirm: () => { throw new Error('não deve pedir confirmação') } },
    printJobStatusLabel: value => value,
    notify: (...args) => notifications.push(args),
    cancelQueuedPrintJob: (...args) => requests.push(args)
  }
  vm.runInNewContext(code, context)
  await context.cancel({ id: 'job-1', status: 'starting', startConfirmation: 'unconfirmed' })
  assert.equal(requests.length, 0)
  assert.match(notifications[0][0], /não tente iniciar novamente/i)
})

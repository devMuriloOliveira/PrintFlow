const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const page = fs.readFileSync(path.join(__dirname, '../app/components/impressoras/ImpressorasPage.vue'), 'utf8')

function buttonState(label, { status, loading = false, readinessError = '' }) {
  const button = [...page.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
    .map(([tag]) => tag)
    .find(tag => tag.includes(`${label}</button>`))
  assert.ok(button, `Botão ${label} encontrado no template`)
  const expression = button.match(/:disabled="([^"]+)"/)?.[1]
  assert.ok(expression, `Estado desabilitado de ${label} encontrado`)
  const context = {
    job: { status },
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

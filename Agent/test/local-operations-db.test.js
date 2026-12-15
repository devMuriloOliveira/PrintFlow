import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import {
  executeAgentCommand,
  flushPendingCommandCompletions,
  flushPendingEvents,
  flushPendingProductionMetrics
} from '../src/commands/commandExecution.js'

import {
  createLocalOperationsDb
} from '../src/storage/localOperationsDb.js'
import { monitorPrintJobCompletion, runPersistedProductionJobMonitor } from '../src/printing/productionJobMonitor.js'

const createStore = async () => {
  const directory =
    await fs.mkdtemp(
      path.join(
        os.tmpdir(),
        'printflow-agent-operations-'
      )
    )

  return {
    directory,
    operations:
      createLocalOperationsDb({
        databasePath:
          path.join(
            directory,
            'agent-operations.sqlite'
          )
})

  }
}

test('lista metricas locais por tipo com limite seguro para heartbeat', async () => {
  const { directory, operations } = await createStore()
  try {
    operations.upsertLocalState('operational_metric', 'printer_status:moonraker', { category: 'printer_status', count: 4 })
    operations.upsertLocalState('other', 'private', { password: 'not-selected' })

    assert.deepEqual(operations.listLocalStatesByType('operational_metric', 50).map(item => ({
      entityType: item.entityType,
      entityId: item.entityId,
      state: item.state
    })), [{
      entityType: 'operational_metric',
      entityId: 'printer_status:moonraker',
      state: { category: 'printer_status', count: 4 }
    }])
    assert.equal(operations.listLocalStatesByType('operational_metric', 0).length, 1)
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test(
  'persiste resultado e impede executar novamente o mesmo command_id',
  async () => {
    const {
      directory,
      operations
    } = await createStore()

    const command = {
      id: 'command-idempotente-1',
      type: 'start_print'
    }

    let executions = 0

    const execute = async () => {
      executions += 1
      return {
        success: true,
        printStarted: true
      }
    }

    const first =
      await executeAgentCommand({
        command,
        operations,
        execute
      })

    const second =
      await executeAgentCommand({
        command,
        operations,
        execute
      })

    assert.equal(
      executions,
      1
    )
    assert.deepEqual(
      second,
      first
    )

    operations.close()

    const reopened =
      createLocalOperationsDb({
        databasePath:
          path.join(
            directory,
            'agent-operations.sqlite'
          )
      })

    const afterRestart =
      await executeAgentCommand({
        command,
        operations: reopened,
        execute
      })

    assert.equal(
      executions,
      1
    )
    assert.deepEqual(
      afterRestart,
      first
    )

    reopened.close()
    await fs.rm(
      directory,
      {
        recursive: true,
        force: true
      }
    )
  }
)

test('persiste metricas de conclusao e sincroniza apos falha de rede', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'printflow-agent-metrics-'))
  const operations = createLocalOperationsDb({ databasePath: path.join(directory, 'agent.sqlite') })
  operations.queueProductionMetrics({ printJobId: 'job-1', payload: { status: 'completed', idempotencyKey: 'metric-1', actualPrintSeconds: 10 } })
  let reported = 0
  const synchronized = await flushPendingProductionMetrics({
    operations,
    report: async (printJobId, payload) => { reported += 1; assert.equal(printJobId, 'job-1'); assert.equal(payload.idempotencyKey, 'metric-1') }
  })
  assert.equal(synchronized, 1)
  assert.equal(reported, 1)
  assert.equal(operations.listPendingProductionMetrics().length, 0)
  operations.close()
  await fs.rm(directory, { recursive: true, force: true })
})

test('persiste monitoramento de Production Job para retomar apos reinicio', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'printflow-agent-monitor-'))
  const databasePath = path.join(directory, 'agent.sqlite')
  const operations = createLocalOperationsDb({ databasePath })
  operations.queueProductionJobMonitor({
    printJobId: 'job-monitor-1',
    commandId: 'command-monitor-1',
    printer: { id: 'printer-1', protocol: 'bambu' },
    startedAt: '2026-09-21T12:00:00.000Z'
  })
  operations.close()

  const reopened = createLocalOperationsDb({ databasePath })
  assert.deepEqual(reopened.listPendingProductionJobMonitors(), [{
    printJobId: 'job-monitor-1',
    commandId: 'command-monitor-1',
    printer: { id: 'printer-1', protocol: 'bambu' },
    startedAt: '2026-09-21T12:00:00.000Z',
    createdAt: reopened.listPendingProductionJobMonitors()[0].createdAt
  }])
  reopened.acknowledgeProductionJobMonitor('job-monitor-1')
  assert.equal(reopened.listPendingProductionJobMonitors().length, 0)
  reopened.close()
  await fs.rm(directory, { recursive: true, force: true })
})

test('transfere captura terminal para outbox e remove monitor atomicamente antes da reabertura', async () => {
  const { directory, operations } = await createStore()
  const databasePath = operations.databasePath
  const payload = { commandId: '42', status: 'completed', idempotencyKey: 'agent-42-completion', actualPrintSeconds: 118 }
  let reopened
  try {
    operations.queueProductionJobMonitor({ printJobId: 'job-42', commandId: '42', printer: { id: 'printer-42' } })
    operations.queueProductionJobCompletion({ printJobId: 'job-42', commandId: '42', payload })
    assert.equal(operations.listPendingProductionJobMonitors().length, 0)
    operations.close()
    reopened = createLocalOperationsDb({ databasePath })
    assert.deepEqual(reopened.listPendingProductionJobMonitors(), [])
    assert.deepEqual(reopened.listPendingProductionMetrics().map(item => item.payload), [payload])
  } finally {
    if (reopened) reopened.close()
    else operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('handoff exige monitor do mesmo comando e preserva monitor mais recente', async () => {
  const { directory, operations } = await createStore()
  try {
    const payload = { commandId: '42', status: 'completed', idempotencyKey: 'agent-42-completion' }
    assert.throws(() => operations.queueProductionJobCompletion({ printJobId: 'job-42', commandId: '42', payload }), /monitor/i)
    operations.queueProductionJobMonitor({ printJobId: 'job-42', commandId: '43', printer: { id: 'printer-42' } })
    assert.throws(() => operations.queueProductionJobCompletion({ printJobId: 'job-42', commandId: '42', payload }), /comando/i)
    assert.equal(operations.listPendingProductionMetrics().length, 0)
    assert.equal(operations.listPendingProductionJobMonitors()[0].commandId, '43')
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('colisao de chave preserva primeiro snapshot e recusa payload ou job divergentes', async () => {
  const { directory, operations } = await createStore()
  try {
    const payload = { commandId: '42', status: 'completed', idempotencyKey: 'agent-42-completion', actualPrintSeconds: 118 }
    operations.queueProductionMetrics({ printJobId: 'job-42', payload })
    assert.throws(() => operations.queueProductionMetrics({ printJobId: 'job-42', payload: { ...payload, actualPrintSeconds: 999 } }), /conflit/i)
    assert.throws(() => operations.queueProductionMetrics({ printJobId: 'job-other', payload }), /conflit/i)
    assert.deepEqual(operations.listPendingProductionMetrics().map(item => item.payload), [payload])
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('recupera pares historicos monitor e snapshot pendente ou dead-letter sem modificar captura', async () => {
  const { directory, operations } = await createStore()
  try {
    for (const deadLetter of [false, true]) {
      const commandId = deadLetter ? '43' : '42'
      const printJobId = `job-${commandId}`
      const payload = { status: 'completed', idempotencyKey: `agent-${commandId}-completion`, actualPrintSeconds: 118 }
      operations.queueProductionJobMonitor({ printJobId, commandId, printer: { id: 'printer-42' } })
      const metricId = operations.queueProductionMetrics({ printJobId, payload })
      if (deadLetter) operations.deadLetterProductionMetric(metricId, 'rejeicao 409')
      const result = operations.queueProductionJobCompletion({ printJobId, commandId })
      assert.equal(result.queued, true)
      assert.deepEqual(operations.listPendingProductionJobMonitors(), [])
      const stored = deadLetter ? operations.listDeadLetterProductionMetrics()[0] : operations.listPendingProductionMetrics()[0]
      assert.deepEqual(stored.payload, payload)
      assert.equal(stored.attempts, deadLetter ? 1 : 0)
    }
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('recuperacao rejeita captura de outro job ou comando e handoff preserva divergencia', async () => {
  const { directory, operations } = await createStore()
  try {
    operations.queueProductionJobMonitor({ printJobId: 'job-42', commandId: '42', printer: { id: 'printer-42' } })
    const payload = { commandId: '99', status: 'completed', idempotencyKey: 'agent-42-completion', actualPrintSeconds: 118 }
    const metricId = operations.queueProductionMetrics({ printJobId: 'job-other', payload })
    assert.throws(() => operations.queueProductionJobCompletion({ printJobId: 'job-42', commandId: '42' }), /conflit/i)
    assert.equal(operations.listPendingProductionJobMonitors().length, 1)
    assert.deepEqual(operations.listPendingProductionMetrics()[0].payload, payload)
    operations.acknowledgeProductionMetric(metricId)
    operations.queueProductionMetrics({ printJobId: 'job-42', payload })
    assert.throws(() => operations.queueProductionJobCompletion({ printJobId: 'job-42', commandId: '42' }), /conflit/i)
    assert.equal(operations.listPendingProductionJobMonitors().length, 1)
    assert.deepEqual(operations.listPendingProductionMetrics()[0].payload, payload)
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('falha ao remover monitor reverte insercao da captura terminal na mesma transacao', async () => {
  const { directory, operations } = await createStore()
  try {
    operations.queueProductionJobMonitor({ printJobId: 'job-42', commandId: '42', printer: { id: 'printer-42' } })
    const fixture = new DatabaseSync(operations.databasePath)
    fixture.exec("create trigger fail_monitor_delete before delete on production_job_monitors begin select raise(abort, 'fixture rollback handoff'); end")
    fixture.close()
    assert.throws(() => operations.queueProductionJobCompletion({
      printJobId: 'job-42', commandId: '42',
      payload: { commandId: '42', status: 'completed', idempotencyKey: 'agent-42-completion' }
    }), /fixture rollback handoff/)
    assert.deepEqual(operations.listPendingProductionMetrics(), [])
    assert.equal(operations.listPendingProductionJobMonitors().length, 1)
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('runner usado pelo runtime persiste antes do HTTP e reenvia snapshot identico apos resposta perdida e reabertura', async () => {
  const { directory, operations } = await createStore()
  const databasePath = operations.databasePath
  const monitor = { printJobId: 'job-42', commandId: '42', printer: { id: 'printer-42' }, startedAt: '2026-12-10T12:00:00.000Z' }
  let reopened
  try {
    operations.queueProductionJobMonitor(monitor)
    let statusChecks = 0
    let unpins = 0
    const result = await runPersistedProductionJobMonitor({
      monitor,
      context: { apiUrl: 'https://api.example.test', credentials: { agentId: 'agent-test', agentSecret: 'test-secret' } },
      operations,
      monitorCompletion: options => monitorPrintJobCompletion({ ...options, getStatus: async () => {
        statusChecks += 1
        return { state: 'completed', actualPrintSeconds: 118, actualFilamentGrams: 4.25 }
      } }),
      unpin: async () => {
        unpins += 1
        assert.equal(operations.listPendingProductionJobMonitors().length, 0)
        assert.equal(operations.listPendingProductionMetrics().length, 1)
      }
    })
    assert.deepEqual(result, { queued: true })
    assert.equal(statusChecks, 1)
    assert.equal(unpins, 1)
    const payloads = []
    const initialTime = Date.now()
    const failed = await flushPendingProductionMetrics({
      operations, now: () => initialTime, random: () => 0.5,
      report: async (_id, payload) => {
        assert.deepEqual(operations.listPendingProductionJobMonitors(), [])
        payloads.push(JSON.parse(JSON.stringify(payload)))
        await Promise.resolve()
        throw new Error('resposta perdida depois da gravacao remota simulada')
      }
    })
    assert.equal(failed, 0)
    operations.close()
    reopened = createLocalOperationsDb({ databasePath })
    assert.deepEqual(reopened.listPendingProductionJobMonitors(), [])
    assert.equal(await flushPendingProductionMetrics({
      operations: reopened, now: () => initialTime + 10_000,
      report: async (_id, payload) => { payloads.push(JSON.parse(JSON.stringify(payload))); return { idempotent: true } }
    }), 1)
    assert.equal(statusChecks, 1)
    assert.equal(payloads.length, 2)
    assert.deepEqual(payloads[1], payloads[0])
    assert.equal(payloads[0].actualPrintSeconds, 118)
    assert.equal(payloads[0].actualFilamentGrams, 4.25)
    assert.deepEqual(reopened.listPendingProductionMetrics(), [])
  } finally {
    if (reopened) reopened.close()
    else operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('runner recupera snapshot historico inclusive dead-letter sem consultar impressora ou reativar envio', async () => {
  const { directory, operations } = await createStore()
  try {
    for (const deadLetter of [false, true]) {
      const commandId = deadLetter ? '43' : '42'
      const printJobId = `job-${commandId}`
      const monitor = { printJobId, commandId, printer: { id: 'printer-42' } }
      operations.queueProductionJobMonitor(monitor)
      const payload = { status: 'completed', idempotencyKey: `agent-${commandId}-completion`, actualPrintSeconds: 118 }
      const id = operations.queueProductionMetrics({ printJobId, payload })
      if (deadLetter) operations.deadLetterProductionMetric(id, '409 divergencia')
      let polls = 0
      await runPersistedProductionJobMonitor({
        monitor, operations,
        monitorCompletion: async () => { polls += 1; throw new Error('nao deveria consultar') },
        unpin: async () => {}
      })
      assert.equal(polls, 0)
      assert.deepEqual(operations.listPendingProductionJobMonitors(), [])
      if (deadLetter) assert.deepEqual(operations.listDeadLetterProductionMetrics()[0].payload, payload)
      else assert.deepEqual(operations.listPendingProductionMetrics()[0].payload, payload)
    }
    assert.equal(operations.getDeadLetterProductionMetricCount(), 1)
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('falha de unpin apos persistencia nao reativa monitor nem altera captura', async () => {
  const { directory, operations } = await createStore()
  try {
    const monitor = { printJobId: 'job-42', commandId: '42', printer: { id: 'printer-42' } }
    operations.queueProductionJobMonitor(monitor)
    await assert.rejects(runPersistedProductionJobMonitor({
      monitor, operations,
      monitorCompletion: options => monitorPrintJobCompletion({
        ...options, context: { apiUrl: 'https://api.example.test', credentials: {} },
        getStatus: async () => ({ state: 'completed', actualPrintSeconds: 118 })
      }),
      unpin: async () => { throw new Error('fixture unpin falhou') }
    }), /fixture unpin falhou/)
    assert.deepEqual(operations.listPendingProductionJobMonitors(), [])
    assert.equal(operations.listPendingProductionMetrics()[0].payload.actualPrintSeconds, 118)
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('outbox mantem captura definitiva e esgota retries transitórios sem recapturar telemetria', async () => {
  const { directory, operations } = await createStore()
  try {
    const initialTime = Date.now()
    for (const status of [409, 422, 503]) {
      const commandId = String(status)
      const printJobId = `job-${status}`
      const payload = { commandId, status: 'completed', idempotencyKey: `agent-${commandId}-completion`, actualPrintSeconds: 118 }
      operations.queueProductionJobMonitor({ printJobId, commandId, printer: { id: 'printer-42' } })
      operations.queueProductionJobCompletion({ printJobId, commandId, payload })
      const snapshots = []
      const report = async (_id, metrics) => {
        snapshots.push(JSON.parse(JSON.stringify(metrics)))
        throw Object.assign(new Error(`rejeicao ${status}`), { response: { status } })
      }
      await flushPendingProductionMetrics({ operations, report, now: () => initialTime, maxAttempts: 2, random: () => 0.5 })
      if (status === 503) {
        assert.equal(operations.listPendingProductionMetrics(20, new Date(initialTime + 10_000).toISOString()).length, 1)
        await flushPendingProductionMetrics({ operations, report, now: () => initialTime + 10_000, maxAttempts: 2 })
        assert.equal(snapshots.length, 2)
        assert.deepEqual(snapshots[1], snapshots[0])
      } else assert.equal(snapshots.length, 1)
      assert.deepEqual(operations.listDeadLetterProductionMetrics()[0].payload, payload)
      assert.deepEqual(operations.listPendingProductionJobMonitors(), [])
    }
    assert.equal(operations.getDeadLetterProductionMetricCount(), 3)
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('falha SQLite no runner preserva monitor sem enviar HTTP e sem recapturar', async () => {
  const { directory, operations } = await createStore()
  try {
    const monitor = { printJobId: 'job-42', commandId: '42', printer: { id: 'printer-42' } }
    operations.queueProductionJobMonitor(monitor)
    const fixture = new DatabaseSync(operations.databasePath)
    fixture.exec("create trigger fail_metric_insert before insert on production_metrics begin select raise(rollback, 'fixture insert rollback'); end")
    fixture.close()
    let statusChecks = 0
    let unpins = 0
    await assert.rejects(runPersistedProductionJobMonitor({
      monitor, operations,
      context: { apiUrl: 'https://api.example.test', credentials: {} },
      monitorCompletion: options => monitorPrintJobCompletion({ ...options,
        getStatus: async () => { statusChecks += 1; return { state: 'completed', actualPrintSeconds: 118 } },
        maxPolls: 2, wait: async () => {}
      }),
      unpin: async () => { unpins += 1 }
    }), /fixture insert rollback/)
    assert.equal(statusChecks, 1)
    assert.equal(unpins, 0)
    assert.equal(operations.listPendingProductionJobMonitors().length, 1)
    assert.deepEqual(operations.listPendingProductionMetrics(), [])
    let reports = 0
    assert.equal(await flushPendingProductionMetrics({ operations, report: async () => { reports += 1 } }), 0)
    assert.equal(reports, 0)
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('dois flushes concorrentes usam a mesma captura sem recriar monitor apos resposta perdida', async () => {
  const { directory, operations } = await createStore()
  try {
    const payload = { commandId: '42', status: 'completed', idempotencyKey: 'agent-42-completion', actualPrintSeconds: 118 }
    operations.queueProductionJobMonitor({ printJobId: 'job-42', commandId: '42', printer: { id: 'printer-42' } })
    operations.queueProductionJobCompletion({ printJobId: 'job-42', commandId: '42', payload })
    const snapshots = []
    let releaseFirst
    let markFirstStarted
    const firstStarted = new Promise(resolve => { markFirstStarted = resolve })
    const firstBlocked = new Promise(resolve => { releaseFirst = resolve })
    const first = flushPendingProductionMetrics({ operations, report: async (_id, metrics) => {
      snapshots.push(JSON.parse(JSON.stringify(metrics)))
      markFirstStarted()
      await firstBlocked
      throw new Error('resposta perdida no primeiro flush')
    } })
    await firstStarted
    assert.equal(await flushPendingProductionMetrics({ operations, report: async (_id, metrics) => {
      snapshots.push(JSON.parse(JSON.stringify(metrics)))
      return { idempotent: true }
    } }), 1)
    releaseFirst()
    assert.equal(await first, 0)
    assert.deepEqual(snapshots, [payload, payload])
    assert.deepEqual(operations.listPendingProductionMetrics(), [])
    assert.deepEqual(operations.listPendingProductionJobMonitors(), [])
  } finally {
    operations.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test(
  'migra banco local existente para o schema versionado sem perder comando',
  async () => {
    const directory =
      await fs.mkdtemp(
        path.join(
          os.tmpdir(),
          'printflow-agent-schema-'
        )
      )

    const databasePath =
      path.join(
        directory,
        'agent-operations.sqlite'
      )

    const legacy =
      new DatabaseSync(
        databasePath
      )

    legacy.exec(
      `
        create table processed_commands (
          command_id text primary key,
          command_type text not null,
          state text not null,
          result_json text,
          created_at text not null,
          completed_at text
        );
        insert into processed_commands (
          command_id,
          command_type,
          state,
          result_json,
          created_at,
          completed_at
        ) values (
          'legacy-command-1',
          'printer_status',
          'completed',
          '{"success":true}',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z'
        );
      `
    )
    legacy.close()

    const operations =
      createLocalOperationsDb({
        databasePath
      })

    assert.equal(
      operations.schemaVersion,
      8
    )
    assert.deepEqual(
      operations.begin({
        id: 'legacy-command-1',
        type: 'printer_status'
      }),
      {
        status: 'completed',
        result: {
          success: true
        }
      }
    )

    operations.close()
    await fs.rm(
      directory,
      {
        recursive: true,
        force: true
      }
    )
  }
)

test(
  'mantem conclusao no SQLite ate o backend confirmar',
  async () => {
    const {
      directory,
      operations
    } = await createStore()

    await executeAgentCommand({
      command: {
        id: 'command-outbox-1',
        type: 'printer_status'
      },
      operations,
      execute: async () => ({
        success: true,
        status: {
          state: 'idle'
        }
      })
    })

    const attempts = []

    const initialTime = Date.now()
    const failed = await flushPendingCommandCompletions({
      operations,
      now: () => initialTime,
      complete: async commandId => {
        attempts.push(commandId)
        throw new Error('rede indisponivel')
      }
    })
    assert.equal(failed, 0)

    assert.equal(
      operations.listPendingCompletions(20, new Date(initialTime + 10_000).toISOString())
        .length,
      1
    )

    const flushed =
      await flushPendingCommandCompletions({
        operations,
        now: () => initialTime + 10_000,
        complete: async (
          commandId,
          result
        ) => {
          attempts.push(
            commandId
          )
          assert.equal(
            result.success,
            true
          )
        }
      })

    assert.equal(
      flushed,
      1
    )
    assert.deepEqual(
      attempts,
      [
        'command-outbox-1',
        'command-outbox-1'
      ]
    )
    assert.equal(
      operations.listPendingCompletions()
        .length,
      0
    )

    operations.close()
    await fs.rm(
      directory,
      {
        recursive: true,
        force: true
      }
    )
  }
)

test(
  'recupera inicio interrompido como incerto antes de reiniciar',
  async () => {
    const {
      directory,
      operations
    } = await createStore()

    operations.begin({
      id: 'command-interrompido-1',
      type: 'start_print'
    })

    operations.close()

    const reopened =
      createLocalOperationsDb({
        databasePath:
          path.join(
            directory,
            'agent-operations.sqlite'
          )
      })

    assert.equal(
      reopened.recoverInterruptedCommands(),
      1
    )

    const recovered =
      reopened.begin({
        id: 'command-interrompido-1',
        type: 'start_print'
      })

    assert.equal(
      recovered.status,
      'completed'
    )
    assert.equal(
      recovered.result.code,
      'agent_restarted'
    )
    assert.equal(recovered.result.success, true)
    assert.equal(recovered.result.result.startConfirmation, 'unconfirmed')
    assert.equal(
      reopened.listPendingCompletions().length,
      1
    )

    reopened.close()
    await fs.rm(
      directory,
      {
        recursive: true,
        force: true
      }
    )
  }
)

test(
  'persiste eventos agregados e os mantém até sincronização',
  async () => {
    const {
      directory,
      operations
    } = await createStore()

    operations.queueEvent(
      'command.completed',
      {
        commandId:
          'command-event-1',
        success:
          true
      }
    )

    const initialTime = Date.now()
    const failed = await flushPendingEvents({
      operations,
      now: () => initialTime,
      random: () => 0.5,
      publish: async () => { throw new Error('rede indisponivel') }
    })
    assert.equal(failed, 0)

    assert.equal(
      operations.listPendingEvents(20, new Date(initialTime + 10_000).toISOString()).length,
      1
    )
    assert.equal(
      operations.listPendingEvents(20, new Date(initialTime + 10_000).toISOString())[0].attempts,
      1
    )

    const synchronized =
      await flushPendingEvents({
        operations,
        now: () => initialTime + 10_000,
        publish: async event => {
          assert.equal(
            event.type,
            'command.completed'
          )
          assert.equal(
            event.payload.commandId,
            'command-event-1'
          )
        }
      })

    assert.equal(
      synchronized,
      1
    )
    assert.equal(
      operations.listPendingEvents().length,
      0
    )

    operations.close()
    await fs.rm(
      directory,
      {
        recursive: true,
        force: true
      }
    )
  }
)

test('evento defeituoso vai para dead-letter e não bloqueia eventos posteriores', async () => {
  const { directory, operations } = await createStore()
  operations.queueEvent('test.valid.first', { order: 1 })
  operations.queueEvent('test.invalid', { order: 2 })
  operations.queueEvent('test.valid.last', { order: 3 })
  const delivered = []

  const synchronized = await flushPendingEvents({
    operations,
    publish: async event => {
      if (event.type === 'test.invalid') {
        const error = new Error('payload rejected')
        error.statusCode = 400
        throw error
      }
      delivered.push(event.type)
    }
  })

  assert.equal(synchronized, 2)
  assert.deepEqual(delivered, ['test.valid.first', 'test.valid.last'])
  assert.deepEqual(operations.getOutboxEventCounts(), { pending: 0, retrying: 0, dead_letter: 1 })
  assert.deepEqual(operations.listPendingEvents(), [])
  assert.equal(operations.listDeadLetterEvents()[0].eventType, 'test.invalid')
  assert.deepEqual(operations.listDeadLetterEvents()[0].payload, { order: 2 })

  operations.close()
  await fs.rm(directory, { recursive: true, force: true })
})

test('falha de uma métrica ou conclusão não bloqueia os itens seguintes', async () => {
  const { directory, operations } = await createStore()
  operations.queueProductionMetrics({ printJobId: 'job-a', payload: { idempotencyKey: 'metric-a' } })
  operations.queueProductionMetrics({ printJobId: 'job-b', payload: { idempotencyKey: 'metric-b' } })
  const metricResult = await flushPendingProductionMetrics({
    operations,
    report: async (_id, payload) => {
      if (payload.idempotencyKey === 'metric-a') {
        const error = new Error('invalid metric')
        error.statusCode = 422
        throw error
      }
    }
  })
  assert.equal(metricResult, 1)
  assert.equal(operations.getDeadLetterProductionMetricCount(), 1)
  assert.equal(operations.listPendingProductionMetrics().length, 0)

  for (const commandId of ['completion-a', 'completion-b']) {
    await executeAgentCommand({ command: { id: commandId, type: 'printer_status' }, operations, execute: async () => ({ success: true }) })
  }
  const completed = []
  const completionResult = await flushPendingCommandCompletions({ operations, complete: async id => {
    if (id === 'completion-a') throw new Error('temporarily offline')
    completed.push(id)
  } })
  assert.equal(completionResult, 1)
  assert.deepEqual(completed, ['completion-b'])
  assert.equal(operations.listPendingCompletions(20, new Date(Date.now() + 10_000).toISOString()).length, 1)

  operations.close()
  await fs.rm(directory, { recursive: true, force: true })
})

test(
  'persiste ultimo estado local de impressora e job',
  async () => {
    const {
      directory,
      operations
    } = await createStore()

    await executeAgentCommand({
      command: {
        id: 'command-state-1',
        type: 'printer_status',
        payload: {
          agentPrinterId: 'printer-1',
          printJobId: 'job-1'
        }
      },
      operations,
      execute: async () => ({
        success: true,
        status: {
          state: 'printing',
          progress: 42
        }
      })
    })

    assert.equal(
      operations.getLocalState(
        'printer',
        'printer-1'
      ).state.status.state,
      'printing'
    )
    assert.equal(
      operations.getLocalState(
        'job',
        'job-1'
      ).state.status.progress,
      42
    )

    operations.close()
    await fs.rm(
      directory,
      {
        recursive: true,
        force: true
      }
    )
  }
)

test('remove estados locais antigos sem tocar em filas pendentes', async () => {
  const { directory, operations } = await createStore()
  operations.upsertLocalState('job', 'old-job', { status: 'completed' })
  operations.upsertLocalState('job', 'recent-job', { status: 'printing' })
  operations.queueEvent('test.pending', { retained: true })

  const legacy = new DatabaseSync(operations.databasePath)
  legacy.prepare('update local_states set updated_at = ? where entity_id = ?')
    .run(new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(), 'old-job')
  legacy.close()

  assert.equal(operations.pruneLocalStates(), 1)
  assert.equal(operations.getLocalState('job', 'old-job'), null)
  assert.deepEqual(operations.getLocalState('job', 'recent-job').state, { status: 'printing' })
  assert.equal(operations.listPendingEvents().length, 1)

  operations.close()
  await fs.rm(directory, { recursive: true, force: true })
})

test('retencao apaga comandos reconhecidos pelo backend e preserva conclusoes pendentes', async () => {
  const { directory, operations } = await createStore()
  for (const commandId of ['acked-old', 'acked-middle', 'acked-new', 'pending-old']) {
    operations.begin({ id: commandId, type: 'printer_status' })
    operations.recordResult(commandId, { success: true, commandId })
  }
  operations.acknowledgeCompletion('acked-old')
  operations.acknowledgeCompletion('acked-middle')
  operations.acknowledgeCompletion('acked-new')

  const legacy = new DatabaseSync(operations.databasePath)
  const setCompletedAt = legacy.prepare('update processed_commands set completed_at = ? where command_id = ?')
  setCompletedAt.run('2025-01-01T00:00:00.000Z', 'acked-old')
  setCompletedAt.run('2026-09-27T00:00:00.000Z', 'acked-middle')
  setCompletedAt.run('2026-09-28T00:00:00.000Z', 'acked-new')
  setCompletedAt.run('2025-01-03T00:00:00.000Z', 'pending-old')
  legacy.close()

  const result = operations.pruneLocalData({
    now: Date.parse('2026-09-29T00:00:00.000Z'),
    completedCommandMaxAgeMs: 30 * 24 * 60 * 60 * 1000,
    maxCompletedCommands: 1
  })
  assert.equal(result.processedCommandsRemoved, 2)
  assert.equal(operations.begin({ id: 'acked-old', type: 'printer_status' }).status, 'new')
  assert.equal(operations.begin({ id: 'acked-middle', type: 'printer_status' }).status, 'new')
  assert.equal(operations.begin({ id: 'acked-new', type: 'printer_status' }).status, 'completed')
  assert.deepEqual(operations.begin({ id: 'pending-old', type: 'printer_status' }), {
    status: 'completed',
    result: { success: true, commandId: 'pending-old' }
  })
  assert.equal(operations.listPendingCompletions().length, 1)
  operations.queueEvent('retention.pending')
  operations.queueProductionMetrics({
    printJobId: 'job-pending',
    payload: { status: 'completed', idempotencyKey: 'metric-pending' }
  })
  assert.deepEqual(operations.getPendingCounts(), {
    completions: 1,
    events: 1,
    metrics: 1,
    total: 3
  })

  operations.close()
  await fs.rm(directory, { recursive: true, force: true })
})

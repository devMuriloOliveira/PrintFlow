import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import axios from 'axios'

const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'printflow-octo-confirmation-'))
process.env.PRINTFLOW_AGENT_DATA_DIR = directory
process.env.PRINTFLOW_AGENT_START_PRINT_TIMEOUT_MS = '1000'
const { octoprintAdapter } = await import('../src/printers/adapters/octoprintAdapter.js')
const { handleCommand } = await import('../src/commands/commandHandler.js')
const { connectPrinter } = await import('../src/printers/printerManager.js')
const { executeAgentCommand } = await import('../src/commands/commandExecution.js')
const { createLocalOperationsDb } = await import('../src/storage/localOperationsDb.js')
const { getPrintFileCacheStats } = await import('../src/files/printFileCache.js')
const content = Buffer.from('G28\n')
const filePath = path.join(directory, 'part.gcode')
await fs.writeFile(filePath, content)
let behavior = { status: 201, body: { done: true } }
let uploads = 0
const server = http.createServer(async (request, response) => {
  if (request.method === 'POST') {
    uploads += 1
    for await (const _chunk of request) { /* Drain the multipart request. */ }
    if (behavior.disconnect) return request.socket.destroy()
    if (behavior.hang) return
    response.writeHead(behavior.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(behavior.body))
    return
  }
  if (request.url.startsWith('/api/agents/print-file')) return response.end(content)
  response.setHeader('Content-Type', 'application/json')
  response.end(JSON.stringify(request.url === '/api/job' ? { state: 'Printing', job: { file: { name: 'part.gcode' } } } : {}))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
const connection = { connected: true, baseUrl, apiKey: 'fixture' }
const job = { printFile: { localPath: filePath, name: 'part.gcode' } }
test.after(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await fs.rm(directory, { recursive: true, force: true })
})

test('OctoPrint upload responses never prove physical start, including effectivePrint true', async () => {
  for (const body of [{ done: true }, { effectivePrint: false }, { effectivePrint: true }]) {
    behavior = { status: 201, body }
    const result = await octoprintAdapter.startPrint(connection, job)
    assert.equal(result.success, true)
    assert.equal(result.uploaded, true)
    assert.equal(result.started, false)
    assert.equal(result.startConfirmation, 'unconfirmed')
    assert.deepEqual(result.response, body)
  }
})

test('OctoPrint keeps lost response, 408, redirects and server errors uncertain without retry', async () => {
  for (const outcome of [{ disconnect: true }, { status: 408 }, { status: 302 }, { status: 503 }]) {
    behavior = { body: {}, ...outcome }
    const before = uploads
    const result = await octoprintAdapter.startPrint(connection, job)
    assert.equal(result.success, true)
    assert.equal(result.uploaded, false)
    assert.equal(result.started, false)
    assert.equal(result.startConfirmation, 'unconfirmed')
    assert.equal(uploads, before + 1)
  }
})

test('OctoPrint definitive HTTP rejection remains failure and cancellation before dispatch sends nothing', async () => {
  for (const status of [400, 401, 403, 409, 429]) {
    behavior = { status, body: {} }
    await assert.rejects(octoprintAdapter.startPrint(connection, job), error => error.response.status === status)
  }
  const before = uploads
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(octoprintAdapter.startPrint(connection, job, { signal: controller.signal }))
  assert.equal(uploads, before)
})

test('OctoPrint status supports documented string state', async () => {
  const result = await octoprintAdapter.getStatus(connection)
  assert.equal(result.state, 'Printing')
})

test('command retains cached file and skips monitor after unconfirmed upload or outer operation timeout', async () => {
  const operations = createLocalOperationsDb({ databasePath: path.join(directory, 'commands.sqlite') })
  const originalGet = axios.get
  const originalPost = axios.post
  axios.get = (url, options) => originalGet(url.startsWith('http://192.168.2.25') ? `${baseUrl}/api/version` : url, options)
  axios.post = (_url, body, options) => originalPost(`${baseUrl}/api/files/local`, body, options)
  let monitors = 0
  try {
    await connectPrinter({ protocol: 'octoprint', ip: '192.168.2.25', port: 80 }, { apiKey: 'fixture' })
    for (const [index, outcome] of [{ status: 201, body: { effectivePrint: false } }, { hang: true }].entries()) {
      behavior = outcome
      const command = {
        id: `octo-command-${index}`, type: 'start_print', payload: {
          printJobId: `octo-job-${index}`,
          printer: { protocol: 'octoprint', connectionType: 'network', ip: '192.168.2.25', port: 80 },
          job: { id: `octo-job-${index}`, validationStatus: 'validated', printFile: {
            name: `part-${index}.gcode`, format: 'gcode', storageKey: `fixture/part-${index}.gcode`,
            hash: crypto.createHash('sha256').update(content).digest('hex'), sizeBytes: content.length
          } }
        }
      }
      const result = await executeAgentCommand({ command, operations, context: {
        apiUrl: baseUrl, credentials: { agentId: 'fixture', agentSecret: 'fixture' },
        onPrintJobStarted: () => { monitors += 1 }
      } })
      assert.equal(result.success, true)
      assert.equal(result.result.startConfirmation, 'unconfirmed')
      assert.equal(monitors, 0)
      const before = uploads
      assert.deepEqual(await executeAgentCommand({ command, operations }), result)
      assert.equal(uploads, before)
    }
    assert.ok((await getPrintFileCacheStats()).pinnedFiles > 0)
  } finally {
    axios.get = originalGet
    axios.post = originalPost
    operations.close()
  }
})

test('timeout while waiting for the printer lock fails without reporting an upload attempt', async () => {
  const operations = createLocalOperationsDb({ databasePath: path.join(directory, 'queued-timeout.sqlite') })
  const originalGet = axios.get
  const originalPost = axios.post
  let finishRequest
  axios.get = (url, options) => originalGet(url.startsWith('http://192.168.2.25') ? `${baseUrl}/api/version` : url, options)
  axios.post = () => {
    uploads += 1
    return new Promise(resolve => { finishRequest = resolve })
  }
  const commandFor = id => ({
    id,
    type: 'start_print',
    payload: {
      printJobId: id,
      printer: { protocol: 'octoprint', connectionType: 'network', ip: '192.168.2.25', port: 80 },
      job: { id, validationStatus: 'validated', printFile: {
        name: `${id}.gcode`, format: 'gcode', storageKey: `fixture/${id}.gcode`,
        hash: crypto.createHash('sha256').update(content).digest('hex'), sizeBytes: content.length
      } }
    }
  })
  try {
    await connectPrinter({ protocol: 'octoprint', ip: '192.168.2.25', port: 80 }, { apiKey: 'fixture' })
    behavior = { hang: false }
    const before = uploads
    const first = executeAgentCommand({ command: commandFor('lock-owner'), operations, context: { apiUrl: baseUrl, credentials: { agentId: 'fixture', agentSecret: 'fixture' } } })
    for (let attempt = 0; uploads === before && attempt < 100; attempt += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(uploads, before + 1)

    const queued = await executeAgentCommand({ command: commandFor('lock-waiter'), operations, context: { apiUrl: baseUrl, credentials: { agentId: 'fixture', agentSecret: 'fixture' } } })
    assert.equal(queued.success, false)
    assert.match(queued.error, /Tempo limite/)
    assert.equal(uploads, before + 1)

    finishRequest({ data: { done: true } })
    const dispatched = await first
    assert.equal(dispatched.success, true)
    assert.equal(dispatched.result.startConfirmation, 'unconfirmed')
  } finally {
    axios.get = originalGet
    axios.post = originalPost
    operations.close()
  }
})

test('interrupted physical start stays uncertain on processing claim and after reopening the database', async () => {
  const databasePath = path.join(directory, 'restart.sqlite')
  let operations = createLocalOperationsDb({ databasePath })
  let executions = 0
  try {
    for (const id of ['processing-start', 'restart-start']) operations.begin({ id, type: 'start_print' })
    operations.begin({ id: 'restart-status', type: 'printer_status' })
    const processing = await executeAgentCommand({
      command: { id: 'processing-start', type: 'start_print' }, operations,
      execute: async () => { executions += 1 }
    })
    assert.equal(processing.success, true)
    assert.equal(processing.result.startConfirmation, 'unconfirmed')
    assert.equal(executions, 0)
    operations.close()
    operations = createLocalOperationsDb({ databasePath })
    assert.equal(operations.recoverInterruptedCommands(), 3)
    const restarted = await executeAgentCommand({
      command: { id: 'restart-start', type: 'start_print' }, operations,
      execute: async () => { executions += 1 }
    })
    assert.equal(restarted.success, true)
    assert.equal(restarted.result.started, false)
    assert.equal(restarted.result.startConfirmation, 'unconfirmed')
    assert.equal(executions, 0)
    const legacy = operations.begin({ id: 'restart-status', type: 'printer_status' }).result
    assert.equal(legacy.success, false)
    assert.equal(legacy.code, 'agent_restarted')
  } finally { operations.close() }
})

test('confirmed and legacy success still start monitoring, explicit uncertainty never does', async () => {
  const operations = createLocalOperationsDb({ databasePath: path.join(directory, 'monitor.sqlite') })
  let monitors = 0
  try {
    const results = [
      { success: true, result: { started: true } },
      { success: true, result: { background: true } },
      { success: true, result: { job: { id: 'legacy' } } },
      { success: true, result: { started: false, startConfirmation: 'unconfirmed' } },
      { success: true, startUnconfirmed: true }
    ]
    for (const [index, result] of results.entries()) await executeAgentCommand({
      command: { id: `monitor-${index}`, type: 'start_print' }, operations,
      execute: async () => result,
      context: { onPrintJobStarted: () => { monitors += 1 } }
    })
    assert.equal(monitors, 3)
  } finally { operations.close() }
})

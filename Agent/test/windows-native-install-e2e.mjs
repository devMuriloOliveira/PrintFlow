import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { assertRollbackDatabaseFixture, checkpointRollbackDatabase, createRollbackDatabaseFixture, readRollbackMigrationCount } from './windows-update-rollback-fixture.mjs'
import { assertLegacyRollbackFixture, seedLegacyRollbackFixture } from './windows-legacy-rollback-fixture.mjs'
import { sanitizeLogValue } from '../src/logging/fileLogger.js'

const [setupArgument, zipArgument, previousSetupArgument, previousZipArgument, previousVersionArgument,
  signedUpdateReleaseDirectoryArgument] = process.argv.slice(2)
if (!setupArgument || !zipArgument) {
  throw new Error('Uso: node test/windows-native-install-e2e.mjs <setup.exe> <agent.zip> [setup-anterior.exe zip-anterior.zip [versao-anterior [release-assinada-dir]]]')
}
if (Boolean(previousSetupArgument) !== Boolean(previousZipArgument)) {
  throw new Error('Informe juntos o setup e o ZIP da instalação anterior, ou omita ambos.')
}
if (previousVersionArgument && !previousSetupArgument) {
  throw new Error('Informe uma versão anterior somente junto com o setup e o ZIP anteriores.')
}

const setup = path.resolve(setupArgument)
const zip = path.resolve(zipArgument)
const previousSetup = previousSetupArgument ? path.resolve(previousSetupArgument) : null
const previousZip = previousZipArgument ? path.resolve(previousZipArgument) : null
const signedUpdateReleaseDirectory = signedUpdateReleaseDirectoryArgument ? path.resolve(signedUpdateReleaseDirectoryArgument) : null
if (signedUpdateReleaseDirectory && (!previousSetup || !previousVersionArgument))
  throw new Error('O E2E assinado exige um pacote-base C# e sua versão explícita.')
const currentVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
const previousVersion = previousVersionArgument || currentVersion
const previousUsesLegacyExecutableNames = Boolean(previousSetup && !previousVersionArgument)
let setupForInstall = previousSetup || setup
let zipForInstall = previousZip || zip
const localAppData = path.resolve(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
const testId = `${process.pid}_${Date.now()}`
const installRoot = path.join(localAppData, `FilaAgent-E2E-${testId}`)
const testDataRoot = path.join(localAppData, `FilaAgent-E2E-data-${testId}`)
const taskName = `FilaAgent_E2E_${testId}`
const legacyTaskName = `FilaAgent_E2E_Legacy_${testId}`
const startupRegistryKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const startupValueName = taskName
let activeTaskName = previousSetup ? legacyTaskName : taskName
let legacyTaskMigrationPending = Boolean(previousSetup)
const pairCode = `E2E-${String(process.pid).padStart(6, '0')}`
const pairCalls = []
let heartbeatCount = 0
let verifyDelayMs = 0
let delayNextVerify = false
let apiServer
let apiPort
let agentPort
let installed = false
let legacyHostProcess = null

assert.equal(path.dirname(installRoot), localAppData, 'test install must stay under LocalAppData')
assert.equal(path.dirname(testDataRoot), localAppData, 'test data must stay under LocalAppData')
assert.ok(!await exists(installRoot), 'unique test install path already exists')
assert.ok(!await exists(testDataRoot), 'unique test data path already exists')
assert.ok(['printflowagentsetup.exe', 'fila-agent-setup.exe', 'fila-agent-test-setup.exe', 'filaagent-task-test-setup.exe'].includes(path.basename(setup).toLowerCase()), 'Pass the native C# Fila Agent Setup.exe, not the IExpress release wrapper; IExpress does not accept the test CLI options')

const json = (response, status, value) => {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store'
  })
  response.end(JSON.stringify(value))
}

const readBody = async request => {
  let body = ''
  for await (const chunk of request) body += chunk
  return body ? JSON.parse(body) : {}
}

apiServer = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || '/', `http://${request.headers.host || '127.0.0.1'}`)
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return json(response, 200, { status: 'ok' })
    }
    if (request.method === 'POST' && url.pathname === '/api/agents/pair') {
      const body = await readBody(request)
      pairCalls.push({ code: body.code, version: body.version, machineName: body.machineName })
      if (body.code !== pairCode) return json(response, 400, { error: 'invalid_test_code' })
      return json(response, 200, {
        agentId: `e2e-agent-${testId}`,
        agentSecret: 'e2e-only-secret',
        tenantId: 'e2e-tenant',
        tenantName: 'Isolated install test',
        machineName: body.machineName
      })
    }
    if (request.method === 'POST' && url.pathname === '/api/agents/verify') {
      if (delayNextVerify && verifyDelayMs > 0) {
        delayNextVerify = false
        await delay(verifyDelayMs)
      }
      return json(response, 200, { status: 'ok' })
    }
    if (request.method === 'POST' && url.pathname === '/api/agents/credential/rotate') {
      return json(response, 409, { error: 'rotation_not_needed_in_test' })
    }
    if (request.method === 'GET' && url.pathname === '/api/agents/printers/reconnect') {
      return json(response, 200, { printers: [] })
    }
    if (request.method === 'GET' && url.pathname === '/api/agents/commands/pending') {
      return json(response, 200, { command: null })
    }
    if (request.method === 'POST' && url.pathname === '/api/agents/heartbeat') {
      heartbeatCount += 1
      return json(response, 200, { ok: true })
    }
    if (request.method === 'POST' && url.pathname === '/api/agents/sync-events') {
      const body = await readBody(request)
      return json(response, 200, { accepted: Array.isArray(body.events) ? body.events.length : 0 })
    }
    if (request.method === 'POST' && url.pathname === '/api/agents/commands') {
      return json(response, 200, { ok: true })
    }
    return json(response, 200, {})
  } catch (error) {
    return json(response, 500, { error: error.message })
  }
})

apiServer.on('upgrade', (_request, socket) => socket.destroy())

const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    server.removeListener('error', reject)
    resolve(server.address().port)
  })
})

const getFreePort = async () => {
  const server = createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}

const assertNoAgentHostRunning = () => {
  for (const imageName of ['FilaAgent.exe', 'PrintFlowAgentHost.exe']) {
    const result = spawnSync('tasklist.exe', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV'], {
      encoding: 'utf8', windowsHide: true, timeout: 5_000
    })
    if (result.error) throw result.error
    if (result.status !== 0) {
      throw new Error(`Native install E2E cannot safely check for an active Agent host (tasklist exit ${result.status}); run this local E2E with the required Windows process-inspection permission.`)
    }
    if (String(result.stdout || '').split(/\r?\n/).some(line => line.trim().startsWith(`"${imageName}"`))) {
      throw new Error(`Native install E2E requires all Fila Agent hosts to be closed; found ${imageName}. The test will not stop an existing Agent.`)
    }
  }
}

const run = (file, args, timeoutMs = 180_000) => new Promise((resolve, reject) => {
  const child = spawn(file, args, { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  const timer = setTimeout(() => {
    child.kill()
    reject(new Error(`Timed out running ${path.basename(file)} after ${timeoutMs}ms`))
  }, timeoutMs)
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.once('error', error => {
    clearTimeout(timer)
    reject(Object.assign(new Error(`Could not start ${path.basename(file)}: ${error.message}`), { cause: error }))
  })
  child.once('close', code => {
    clearTimeout(timer)
    resolve({ code, stdout, stderr })
  })
})

const task = (operation, required = true, name = activeTaskName, failureDiagnostics = '') => {
  const result = spawnSync('schtasks.exe', [operation, '/TN', name, ...(operation === '/Delete' ? ['/F'] : [])], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000
  })
  if (required && result.status !== 0) {
    throw new Error(`schtasks ${operation} failed (${result.status}): ${(result.stderr || result.stdout).trim()}\n${failureDiagnostics}`)
  }
  return result
}

const queryStartupEntry = () => spawnSync('reg.exe', ['query', startupRegistryKey, '/v', startupValueName], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 5_000
})

const assertStartupEntry = (expectedHost = 'FilaAgent.exe') => {
  const result = queryStartupEntry()
  assert.equal(result.status, 0, `isolated startup Run entry is missing: ${result.stderr || result.stdout}`)
  assert.ok(result.stdout.includes(expectedHost), `startup command does not target ${expectedHost}: ${result.stdout}`)
  assert.ok(result.stdout.includes('--test-mode'), 'isolated startup command must preserve test mode')
  assert.ok(result.stdout.includes(testDataRoot), 'isolated startup command must preserve its test data directory')
}

const healthUrl = () => `http://127.0.0.1:${agentPort}/healthz`

const waitForHealth = async (predicate, timeoutMs = 90_000) => {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await fetch(healthUrl(), { signal: AbortSignal.timeout(1500) }).then(response => response.json())
      if (predicate(last)) return last
    } catch {}
    await delay(500)
  }
  throw new Error(`Agent health timeout; last response: ${JSON.stringify(last)}`)
}

const waitUntilUnavailable = async (timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(healthUrl(), { signal: AbortSignal.timeout(500) })
    } catch {
      return
    }
    await delay(250)
  }
  throw new Error('Agent listener remained active after ending the isolated scheduled task')
}

const installerArgs = (extra = []) => {
  const installingPreviousPackage = Boolean(previousSetup && setupForInstall === previousSetup)
  const taskNameForInstall = installingPreviousPackage ? legacyTaskName : taskName
  return [
    '--install-package', zipForInstall,
    '--api-url', `http://127.0.0.1:${apiPort}`,
    '--install-dir', installRoot,
    '--test-data-dir', testDataRoot,
    '--task-name', taskNameForInstall,
    ...(legacyTaskMigrationPending && !installingPreviousPackage ? ['--legacy-task-name', legacyTaskName] : []),
    '--local-port', String(agentPort),
    '--test-mode',
    '--quiet',
    ...extra
  ]
}

const restoreLegacyExecutableNames = async () => {
  const host = path.join(installRoot, 'host', 'FilaAgent.exe')
  const setupPath = path.join(installRoot, 'FilaAgentSetup.exe')
  const legacyHost = path.join(installRoot, 'host', 'PrintFlowAgentHost.exe')
  const legacySetup = path.join(installRoot, 'PrintFlowAgentSetup.exe')
  await rename(host, legacyHost)
  await rename(setupPath, legacySetup)
  return legacyHost
}

const waitForChildExit = async (child, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return true
    await delay(100)
  }
  return false
}

const install = async extra => {
  let finished = false
  const observations = []
  const installingPreviousPackage = Boolean(previousSetup && setupForInstall === previousSetup)
  const taskNameForInstall = installingPreviousPackage ? legacyTaskName : taskName
  const running = run(setupForInstall, installerArgs(extra)).finally(() => { finished = true })
  while (!finished) {
    await delay(1500)
    const taskQuery = spawnSync('schtasks.exe', ['/Query', '/TN', taskNameForInstall, '/V', '/FO', 'LIST'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 })
    const processes = ['FilaAgent.exe', 'PrintFlowAgentHost.exe'].map(imageName =>
      spawnSync('tasklist.exe', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 })
    )
    const healthProbe = await fetch(healthUrl(), { signal: AbortSignal.timeout(750) }).then(response => `health=${response.status}`).catch(() => 'health=offline')
    const log = await readFile(path.join(installRoot, 'logs', 'host.log'), 'utf8').catch(() => '')
    observations.push([`at=${new Date().toISOString()}`, healthProbe, `task=${(taskQuery.stdout || taskQuery.stderr || '').trim()}`, `host-process=${processes.map(result => (result.stdout || result.stderr || '').trim()).join('\n')}`, `host-log=${log.trim()}`].join('\n'))
    if (observations.length > 6) observations.shift()
  }
  const result = await running
  result.observations = observations.join('\n\n')
  if (result.code === 0 && setupForInstall === setup) assertStartupEntry()
  if (result.code !== 0) {
    try {
      result.installerLog = await readFile(path.join(testDataRoot, 'installer.log'), 'utf8')
    } catch {}
  }
  return result
}

const cleanup = async () => {
  for (const name of new Set([taskName, legacyTaskName])) {
    const ended = spawnSync('schtasks.exe', ['/End', '/TN', name], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    void ended
    await delay(250)
    const removed = spawnSync('schtasks.exe', ['/Delete', '/TN', name, '/F'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    void removed
  }
  // Only stop the isolated tasks above and children captured by this harness.
  // A port may already belong to an unrelated process after the host exits.
  // If a scoped task cannot stop its host, let locked-file removal fail visibly
  // instead of terminating a process inferred from a reused port.
  await delay(300)
  await rm(installRoot, { recursive: true, force: true })
  await rm(testDataRoot, { recursive: true, force: true })
  const isolatedLegacyOperation = `${path.basename(installRoot)}.legacy-update`
  for (const name of await readdir(localAppData)) {
    if (name !== isolatedLegacyOperation && !name.startsWith(`${isolatedLegacyOperation}.history-`) &&
      name !== `${path.basename(installRoot)}.setup.lock`) continue
    const target = path.resolve(localAppData, name)
    assert.equal(path.dirname(target), localAppData, 'legacy E2E cleanup must remain under LocalAppData')
    await rm(target, { recursive: true, force: true })
  }
}

try {
  assert.ok(await exists(setup), `native setup is missing: ${setup}`)
  assert.ok(await exists(zip), `Agent package ZIP is missing: ${zip}`)
  assertNoAgentHostRunning()
  apiPort = await listen(apiServer)
  agentPort = await getFreePort()

  const unsafeInstallRoot = path.join(localAppData, `FilaAgent-Unsafe-E2E-${testId}`)
  const blockedLogPath = path.join(localAppData, `FilaAgent-E2E-data-blocked-log-${testId}`)
  await writeFile(blockedLogPath, 'force installer log directory failure', 'utf8')
  const rejectedLogFailure = await run(setup, [
    '--install-package', zip,
    '--api-url', `http://127.0.0.1:${apiPort}`,
    '--install-dir', unsafeInstallRoot,
    '--test-data-dir', blockedLogPath,
    '--task-name', taskName,
    '--local-port', String(agentPort),
    '--test-mode', '--quiet'
  ], 10_000)
  assert.equal(rejectedLogFailure.code, 1, 'test scope rejection must not become a CLR crash when its log destination is unwritable')
  assert.equal(await exists(unsafeInstallRoot), false, 'failed logging must not create the rejected install directory')
  await rm(blockedLogPath, { force: true })

  const rejectedTestScope = await run(setup, [
    '--install-package', zip,
    '--api-url', `http://127.0.0.1:${apiPort}`,
    '--install-dir', unsafeInstallRoot,
    '--test-data-dir', testDataRoot,
    '--task-name', taskName,
    '--local-port', String(agentPort),
    '--test-mode', '--quiet'
  ], 10_000)
  assert.equal(rejectedTestScope.code, 1, 'test mode must reject an install directory outside its isolated namespace')
  assert.match(await readFile(path.join(testDataRoot, 'installer.log'), 'utf8'), /isolated FilaAgent-E2E/)
  assert.equal(await exists(unsafeInstallRoot), false, 'rejected test mode must not create an install directory')
  await rm(testDataRoot, { recursive: true, force: true })

  const firstInstall = await install()
  if (firstInstall.code !== 0) {
    const diagnostics = []
    for (const file of [
      path.join(installRoot, 'logs', 'host.log'),
      path.join(installRoot, 'logs', 'agent.log'),
      path.join(installRoot, 'logs', 'error.log'),
      path.join(testDataRoot, 'logs', 'agent.log')
    ]) {
      try { diagnostics.push(`${file}:\n${await readFile(file, 'utf8')}`) } catch {}
    }
    const installingPreviousPackage = Boolean(previousSetup && setupForInstall === previousSetup)
    const taskNameForInstall = installingPreviousPackage ? legacyTaskName : taskName
    const taskQuery = spawnSync('schtasks.exe', ['/Query', '/TN', taskNameForInstall, '/V', '/FO', 'LIST'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    if (taskQuery.stdout || taskQuery.stderr) diagnostics.push(`scheduled task:\n${taskQuery.stdout || taskQuery.stderr}`)
    const healthProbe = await fetch(healthUrl(), { signal: AbortSignal.timeout(1500) }).then(async response => `${response.status} ${await response.text()}`).catch(error => error.message)
    diagnostics.push(`health probe: ${healthProbe}`)
    firstInstall.diagnostics = diagnostics.join('\n\n')
  }
  assert.equal(firstInstall.code, 0, `initial install failed (${firstInstall.code}): ${firstInstall.installerLog || firstInstall.stderr}\n${firstInstall.diagnostics || ''}\n${firstInstall.observations || ''}`)
  installed = true
  task('/Query')
  const installedManifest = await readFile(path.join(installRoot, 'package.json'), 'utf8')
  const initialVersion = previousSetup ? previousVersion : currentVersion
  assert.ok(!installedManifest.startsWith('\uFEFF'), 'installed package manifest must be UTF-8 without a BOM')
  assert.equal(JSON.parse(installedManifest).version, initialVersion)
  if (previousUsesLegacyExecutableNames) {
    assert.ok(await exists(path.join(installRoot, 'host', 'PrintFlowAgentHost.exe')), 'previous package must start with its old host filename')
    assert.ok(await exists(path.join(installRoot, 'PrintFlowAgentSetup.exe')), 'previous package must start with its old setup filename')
    assert.equal(await exists(path.join(installRoot, 'host', 'FilaAgent.exe')), false)
    assert.equal(await exists(path.join(installRoot, 'FilaAgentSetup.exe')), false)
  } else {
    assert.ok(await exists(path.join(installRoot, 'host', 'FilaAgent.exe')), 'Fila Agent host must use the new executable name')
    assert.ok(await exists(path.join(installRoot, 'FilaAgentSetup.exe')), 'uninstaller and updater must use the new setup name')
    assert.equal((await stat(path.join(installRoot, 'FilaAgentSetup.exe'))).size, (await stat(setupForInstall)).size, 'installed uninstaller must match the setup that performed the install')
    assert.equal(await exists(path.join(installRoot, 'host', 'PrintFlowAgentHost.exe')), false, 'new package must not duplicate the previous host executable')
    assert.equal(await exists(path.join(installRoot, 'PrintFlowAgentSetup.exe')), false, 'new package must not duplicate the previous setup executable')
  }
  await waitForHealth(health => health.ok && health.version === initialVersion && health.activePrintJobs === 0)

  const queuedPairing = await fetch(`http://127.0.0.1:${agentPort}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: pairCode })
  })
  assert.equal(queuedPairing.status, 202)
  const pairedHealth = await waitForHealth(health => health.paired && health.cloudConnected && health.activePrintJobs === 0)
  assert.equal(pairedHealth.version, initialVersion)
  assert.ok(pairCalls.some(call => call.code === pairCode && call.version === initialVersion))
  await waitForHealth(() => heartbeatCount > 0)
  const agentCredentialPath = path.join(testDataRoot, 'agent.json')
  const storedAgentCredentialsText = await readFile(agentCredentialPath, 'utf8')
  const storedAgentCredentials = JSON.parse(storedAgentCredentialsText)
  assert.equal(storedAgentCredentials.protection, 'windows-dpapi', 'installed host must protect paired credentials with Windows DPAPI')
  assert.ok(!storedAgentCredentialsText.includes('e2e-only-secret'), 'paired secret must not be readable from the credential file')

  let installedVersion = initialVersion
  let signedUpdateResult = null
  let legacyBaselineRollback = null
  if (previousSetup && initialVersion === '0.1.37') {
    // Keep the real released host and its schema 8 database in place until a
    // candidate migration has failed and that SAME old host reopens the result.
    // A rejection by the legacy maintenance guard must fail this test: it is
    // evidence that the integration is still blocked, not a successful rollback.
    task('/End')
    await waitUntilUnavailable()
    assertNoAgentHostRunning()
    const legacyOperationsPath = path.join(testDataRoot, 'agent-operations.sqlite')
    const expectedLegacyDatabase = seedLegacyRollbackFixture(legacyOperationsPath)
    const supportSentinel = path.join(installRoot, 'host', 'legacy-support-sentinel.txt')
    await writeFile(supportSentinel, 'complete baseline support files must survive rollback\n', 'utf8')
    assertNoAgentHostRunning()
    setupForInstall = setup
    zipForInstall = zip
    const legacyValidationFailure = await install(['--assisted-legacy-update', '--test-fail-after-validation'])
    const legacyDiagnostics = formatInstallerDiagnostics(legacyValidationFailure, [pairCode, 'e2e-only-secret'])
    assert.equal(legacyValidationFailure.code, 1, `legacy candidate validation failure must abort installation\n${legacyDiagnostics}`)
    assert.ok(/Falha de rollback simulada depois da validacao do banco/.test(legacyValidationFailure.installerLog || ''),
      `legacy rollback did not reach candidate migration; the real 0.1.37 transition remains blocked\n${legacyDiagnostics}`)
    // Assisted recovery intentionally reuses the requested task name while
    // changing its executable back to the restored baseline host.
    task('/Query', true, taskName, legacyDiagnostics)
    assert.notEqual(task('/Query', false, legacyTaskName).status, 0,
      'assisted recovery must not leave a second legacy startup task')
    activeTaskName = taskName
    const restoredLegacyHealth = await waitForHealth(health => health.paired && health.cloudConnected && health.version === initialVersion)
    assert.equal(restoredLegacyHealth.activePrintJobs, 0)
    assertLegacyRollbackFixture(legacyOperationsPath, expectedLegacyDatabase)
    assert.equal(JSON.parse(await readFile(path.join(installRoot, 'package.json'), 'utf8')).version, initialVersion,
      'legacy rollback must restore the baseline package, not just report a healthy candidate')
    assert.equal(await readFile(agentCredentialPath, 'utf8'), storedAgentCredentialsText,
      'legacy rollback must preserve baseline pairing credentials')
    assert.equal(await readFile(supportSentinel, 'utf8'), 'complete baseline support files must survive rollback\n',
      'legacy rollback must restore the entire installation, including non-executable support files')
    legacyBaselineRollback = {
      version: initialVersion,
      schema: 8,
      candidateValidationFailed: true,
      previousHostReopened: true,
      outboxAndCommandsPreserved: true,
      credentialsPreserved: true
    }
  }
  if (signedUpdateReleaseDirectory) {
    assert.notEqual(installedVersion, '0.1.37',
      'assisted legacy migration requires a separate signed-update baseline: automatic update from 0.1.37 remains blocked; run this assisted E2E without release-assinada-dir and validate signed updates separately from a maintenance-capable baseline')
    const signedUpdateHarness = fileURLToPath(new URL('./windows-signed-update-e2e.mjs', import.meta.url))
    const signedUpdate = await run(process.execPath, [
      signedUpdateHarness,
      setup,
      signedUpdateReleaseDirectory,
      installRoot,
      testDataRoot,
      `http://127.0.0.1:${apiPort}`,
      String(agentPort),
      activeTaskName,
      initialVersion
    ], 600_000)
    assert.equal(signedUpdate.code, 0,
      `signed update E2E failed (${signedUpdate.code}): ${signedUpdate.stderr || signedUpdate.stdout}`)
    signedUpdateResult = JSON.parse(signedUpdate.stdout.slice(signedUpdate.stdout.indexOf('{')))
    assert.equal(signedUpdateResult.status, 'passed')
    assert.equal(signedUpdateResult.previousVersion, initialVersion)
    installedVersion = signedUpdateResult.version
    setupForInstall = setup
    zipForInstall = zip
    await waitForHealth(health => health.paired && health.cloudConnected && health.version === installedVersion)
  }
  spawnSync('reg.exe', ['delete', startupRegistryKey, '/v', startupValueName, '/f'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 })

  if (previousSetup) {
    setupForInstall = setup
    zipForInstall = zip
    const stillLegacy = installedVersion === '0.1.37'
    const assistedArguments = stillLegacy ? ['--assisted-legacy-update'] : []
    if (stillLegacy) {
      task('/End')
      await waitUntilUnavailable()
      assertNoAgentHostRunning()
    }
    const failedTaskMigration = await install([...assistedArguments, '--test-fail-after-copy'])
    assert.equal(failedTaskMigration.code, 1, `injected task migration unexpectedly succeeded: ${failedTaskMigration.installerLog || failedTaskMigration.stderr}`)
    assert.match(failedTaskMigration.installerLog || '', /Falha de rollback simulada em modo de teste/,
      'copy rollback must reach the candidate-copy injection')
    if (stillLegacy) task('/Query', true, taskName)
    else assert.notEqual(task('/Query', false, taskName).status, 0, 'failed upgrade must not leave the new startup task behind')
    if (stillLegacy) assert.notEqual(task('/Query', false, legacyTaskName).status, 0)
    else task('/Query', true, legacyTaskName)
    await waitForHealth(health => health.paired && health.cloudConnected && health.version === installedVersion)
    if (stillLegacy) {
      task('/End')
      await waitUntilUnavailable()
      assertNoAgentHostRunning()
    }
    const renamedUpgrade = await install(assistedArguments)
    assert.equal(renamedUpgrade.code, 0, `update from the previous C# package failed (${renamedUpgrade.code}): ${renamedUpgrade.installerLog || renamedUpgrade.stderr}\n${renamedUpgrade.observations || ''}`)
    activeTaskName = taskName
    legacyTaskMigrationPending = false
    assert.notEqual(task('/Query', false, legacyTaskName).status, 0, 'successful migration must not retain the previous startup task')
    assert.ok(await exists(path.join(installRoot, 'host', 'FilaAgent.exe')), 'update must replace the old C# host filename')
    assert.ok(await exists(path.join(installRoot, 'FilaAgentSetup.exe')), 'update must replace the old C# setup filename')
    assert.equal(await exists(path.join(installRoot, 'host', 'PrintFlowAgentHost.exe')), false, 'successful update must remove the old host binary')
    assert.equal(await exists(path.join(installRoot, 'PrintFlowAgentSetup.exe')), false, 'successful update must remove the old setup binary')
    task('/Query')
    await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
    installedVersion = currentVersion
  }

  verifyDelayMs = 15_000
  delayNextVerify = true
  task('/End')
  await waitUntilUnavailable()
  const legacyHost = await restoreLegacyExecutableNames()
  legacyHostProcess = spawn(legacyHost, [
    '--api-url', `http://127.0.0.1:${apiPort}`,
    '--local-port', String(agentPort),
    '--data-dir', testDataRoot,
    '--test-mode'
  ], { windowsHide: true, stdio: 'ignore' })
  await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
  const delayedCloudUpdate = await install()
  assert.equal(delayedCloudUpdate.code, 0, `update waited for Cloud reconnect (${delayedCloudUpdate.code}): ${delayedCloudUpdate.installerLog || delayedCloudUpdate.stderr}\n${delayedCloudUpdate.observations || ''}`)
  assert.ok(await waitForChildExit(legacyHostProcess), 'installer must stop the old host executable before replacing it')
  assert.ok(await exists(path.join(installRoot, 'host', 'FilaAgent.exe')), 'update from legacy executable names must install the Fila host')
  assert.ok(await exists(path.join(installRoot, 'FilaAgentSetup.exe')), 'update from legacy executable names must install the Fila setup')
  assert.equal(await exists(path.join(installRoot, 'host', 'PrintFlowAgentHost.exe')), false, 'legacy host must be replaced after a successful update')
  assert.equal(await exists(path.join(installRoot, 'PrintFlowAgentSetup.exe')), false, 'legacy setup must be replaced after a successful update')
  task('/Query')
  await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion, 90_000)
  verifyDelayMs = 0

  const sentinel = path.join(installRoot, 'rollback-sentinel.txt')
  await writeFile(sentinel, 'prior isolated installation must survive a failed upgrade\n', 'utf8')
  task('/End')
  await waitUntilUnavailable()
  const rollbackLegacyHost = await restoreLegacyExecutableNames()
  legacyHostProcess = spawn(rollbackLegacyHost, [
    '--api-url', `http://127.0.0.1:${apiPort}`,
    '--local-port', String(agentPort),
    '--data-dir', testDataRoot,
    '--test-mode'
  ], { windowsHide: true, stdio: 'ignore' })
  await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
  const failedUpgrade = await install(['--test-fail-after-copy'])
  assert.equal(failedUpgrade.code, 1, `injected upgrade unexpectedly succeeded: ${failedUpgrade.installerLog || failedUpgrade.stderr}`)
  assert.match(failedUpgrade.installerLog || '', /Falha de rollback simulada em modo de teste/,
    'copy rollback must reach the injection rather than fail earlier because no host is running')
  assert.equal(await readFile(sentinel, 'utf8'), 'prior isolated installation must survive a failed upgrade\n')
  assert.ok(await exists(path.join(installRoot, 'host', 'PrintFlowAgentHost.exe')), 'rollback must restore the previously installed host filename')
  assert.ok(await exists(path.join(installRoot, 'PrintFlowAgentSetup.exe')), 'rollback must restore the previously installed setup filename')
  assertStartupEntry('PrintFlowAgentHost.exe')
  task('/Query')
  const rolledBackHealth = await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
  assert.equal(rolledBackHealth.activePrintJobs, 0)

  // Exercise failure after candidate validation has written through MigrateSchema.
  // Preserve the preceding E2E's database separately; both files are test-only.
  task('/End')
  await waitUntilUnavailable()
  const operationsPath = path.join(testDataRoot, 'agent-operations.sqlite')
  const preservedOperationsPath = path.join(testDataRoot, 'agent-operations.e2e-preserved.sqlite')
  checkpointRollbackDatabase(operationsPath)
  await rename(operationsPath, preservedOperationsPath)
  await createRollbackDatabaseFixture(operationsPath)
  task('/Run')
  await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
  // The running host already migrated the fixture. Candidate validation still
  // executes its migration UPDATE; no live schema downgrade is needed here.
  const migrationsBeforeCandidate = readRollbackMigrationCount(operationsPath)
  assert.ok(migrationsBeforeCandidate > 0, 'fixture host must initialize its temporary database before the upgrade')
  const failedAfterValidation = await install(['--test-fail-after-validation'])
  assert.equal(failedAfterValidation.code, 1, 'failure after candidate validation must abort installation')
  assert.match(failedAfterValidation.installerLog || '', /Falha de rollback simulada depois da validacao do banco/,
    'failure must reach the post-migration injection, rather than an earlier rejection')
  assert.ok(await exists(path.join(installRoot, 'host', 'PrintFlowAgentHost.exe')), 'post-validation rollback must restore previous binaries')
  assertStartupEntry('PrintFlowAgentHost.exe')
  task('/Query')
  await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
  assertRollbackDatabaseFixture(operationsPath, migrationsBeforeCandidate + 1)
  assert.equal(await readFile(agentCredentialPath, 'utf8'), storedAgentCredentialsText,
    'post-validation rollback must preserve the paired credential file')
  task('/End')
  await waitUntilUnavailable()
  checkpointRollbackDatabase(operationsPath)
  await rm(operationsPath)
  await rename(preservedOperationsPath, operationsPath)
  task('/Run')
  await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)

  task('/End')
  await waitUntilUnavailable()
  task('/Run')
  const heartbeatsBeforeRestart = heartbeatCount
  const restartedHealth = await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
  assert.equal(restartedHealth.activePrintJobs, 0)
  await waitForHealth(() => heartbeatCount > heartbeatsBeforeRestart)
  task('/Delete')
  assert.notEqual(task('/Query', false).status, 0, 'startup task must be removed after it launches the agent')
  await waitForHealth(health => health.paired && health.cloudConnected && health.version === currentVersion)
  const reloadedAgentCredentialsText = await readFile(agentCredentialPath, 'utf8')
  assert.ok(!reloadedAgentCredentialsText.includes('e2e-only-secret'), 'restarted host must keep paired secret protected at rest')

  const uninstall = await run(setup, [
    '--uninstall', '--install-dir', installRoot, '--task-name', taskName, '--test-mode'
  ])
  if (uninstall.code !== 0) {
    try {
      uninstall.installerLog = await readFile(path.join(testDataRoot, 'installer.log'), 'utf8')
    } catch {}
  }
  assert.equal(uninstall.code, 0, `uninstall failed (${uninstall.code}): ${uninstall.installerLog || uninstall.stderr}`)
  const deleteDeadline = Date.now() + 30_000
  while (Date.now() < deleteDeadline && await exists(installRoot)) await delay(250)
  assert.equal(await exists(installRoot), false, 'test install directory remains after uninstall')
  assert.notEqual(task('/Query', false).status, 0, 'isolated scheduled task remains after uninstall')
  assert.notEqual(queryStartupEntry().status, 0, 'isolated startup Run entry remains after uninstall')
  installed = false

  process.stdout.write(JSON.stringify({
    status: 'passed',
    version: currentVersion,
    signedUpdate: signedUpdateResult,
    legacyBaselineRollback,
    installRoot,
    taskName,
    agentPort,
    apiPort,
    paired: true,
    cloudConnected: true,
    unsafeTestScopeRejected: true,
    dpapiCredentialProtectedAtRest: true,
    dpapiCredentialReloadedAfterRestart: true,
    heartbeatCount,
    rollbackMarkerRestored: true,
    postValidationDatabaseRollback: true,
    postValidationOutboxAndCommandPreserved: true,
    runningAgentSurvivesStartupTaskRemoval: true,
    startupRunEntryCreatedAndRemoved: true,
    taskRemoved: true,
    installRemoved: true
  }, null, 2) + '\n')
} finally {
  if (apiServer?.listening) await new Promise(resolve => apiServer.close(resolve))
  if (legacyHostProcess && legacyHostProcess.exitCode === null && legacyHostProcess.signalCode === null) legacyHostProcess.kill()
  if (installed || await exists(installRoot) || await exists(testDataRoot)) await cleanup()
}

function formatInstallerDiagnostics(result, sensitiveValues = []) {
  let text = sanitizeLogValue([
    `installer exit: ${result.code}`,
    `installer log:\n${(result.installerLog || '(unavailable)').slice(-16_000)}`,
    `stderr:\n${(result.stderr || '').slice(-2_000)}`,
    `observations:\n${(result.observations || '').slice(-4_000)}`
  ].join('\n'))
    .replace(/(\bbasic\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/(["']?(?:agentSecret|secret|password|access[_-]?code|pairingCode|api[_-]?key|accessToken|token|credential)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\r\n]+)/gi, '$1[REDACTED]')
  for (const secret of sensitiveValues.filter(Boolean)) text = text.split(secret).join('[REDACTED]')
  return text.slice(-24_000)
}

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

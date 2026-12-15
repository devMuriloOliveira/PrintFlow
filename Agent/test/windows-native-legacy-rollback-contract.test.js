import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { sanitizeLogValue } from '../src/logging/fileLogger.js'

test('legacy rollback errors retain recovery details and hide credentials in installer diagnostics', async () => {
  const source = await readFile(new URL('./windows-native-install-e2e.mjs', import.meta.url), 'utf8')
  const formatter = source.match(/function formatInstallerDiagnostics\(result, sensitiveValues = \[\]\) \{[\s\S]*?\n\}(?=\r?\n)/)?.[0]
  assert.ok(formatter, 'rollback failures must have a sanitizing diagnostic formatter')
  const format = runInNewContext(`(${formatter})`, { sanitizeLogValue })
  const output = format({
    code: 1,
    installerLog: 'AggregateException: Preserve recovery files\nRecoveryError: support DLL missing\nAuthorization: Bearer bearer-value\nAuthorization: Basic basic-value\n{"agentSecret":"secret-value","password":"password-value"}\nhttps://user:pass@127.0.0.1/log?token=query-value\nPair E2E-PAIR with e2e-only-secret',
    stderr: 'recover failed', observations: 'health=offline'
  }, ['E2E-PAIR', 'e2e-only-secret'])
  assert.match(output, /RecoveryError: support DLL missing/)
  assert.match(output, /AggregateException/)
  assert.match(output, /recover failed/)
  assert.match(output, /health=offline/)
  for (const secret of ['bearer-value', 'basic-value', 'secret-value', 'password-value', 'user:pass', 'query-value', 'E2E-PAIR', 'e2e-only-secret']) {
    assert.ok(!output.includes(secret), `diagnostics exposed ${secret}`)
  }
  const scenario = source.slice(source.indexOf("if (previousSetup && initialVersion === '0.1.37')"), source.indexOf('if (signedUpdateReleaseDirectory) {'))
  assert.match(scenario, /const legacyDiagnostics = formatInstallerDiagnostics\(legacyValidationFailure, \[pairCode, 'e2e-only-secret'\]\)/)
  assert.match(scenario, /task\('\/Query', true, taskName, legacyDiagnostics\)/,
    'missing recovered startup task must expose the earlier recovery failure')
  assert.match(source, /schtasks \$\{operation\} failed[\s\S]*\$\{failureDiagnostics\}/)
})

test('native E2E verifies the released legacy database before any successful upgrade', async () => {
  const source = await readFile(new URL('./windows-native-install-e2e.mjs', import.meta.url), 'utf8')
  const start = source.indexOf("if (previousSetup && initialVersion === '0.1.37')")
  const signedUpgrade = source.indexOf('if (signedUpdateReleaseDirectory) {')
  const upgrade = source.indexOf('const renamedUpgrade = await install(assistedArguments)')
  assert.ok(start > 0, 'the real baseline needs a dedicated rollback scenario')
  assert.ok(start < signedUpgrade && start < upgrade,
    'legacy rollback must run before signed or ordinary upgrades change the baseline')
  const scenario = source.slice(start, signedUpgrade)
  const seed = scenario.indexOf('seedLegacyRollbackFixture(legacyOperationsPath)')
  const validation = scenario.indexOf("install(['--assisted-legacy-update', '--test-fail-after-validation'])")
  const verify = scenario.indexOf('assertLegacyRollbackFixture(legacyOperationsPath, expectedLegacyDatabase)')
  assert.ok(seed > 0 && validation > seed && verify > validation)
  assert.match(scenario, /Falha de rollback simulada depois da validacao do banco/,
    'a maintenance rejection must not masquerade as an exercised rollback')
  assert.match(scenario, /health\.version === initialVersion/,
    'the actual previous host must reopen the restored database')
  assert.match(scenario, /storedAgentCredentialsText/)
  assert.match(scenario, /activeTaskName = taskName/,
    'assisted recovery resumes the restored host through the requested task name')
  const stoppedBeforeValidation = scenario.slice(seed, validation)
  assert.match(stoppedBeforeValidation, /assertNoAgentHostRunning\(\)/,
    'assisted legacy installation requires the operator to stop the unprotected host first')
  assert.doesNotMatch(stoppedBeforeValidation, /task\('\/Run'\)/,
    'the seeded baseline must stay stopped until the assisted Setup owns the transition')
  assert.doesNotMatch(scenario, /createRollbackDatabaseFixture|PRAGMA user_version|--(?:skip|bypass|force)/)
})

test('native E2E uses assisted mode for each remaining legacy attempt and verifies the complete installation', async () => {
  const source = await readFile(new URL('./windows-native-install-e2e.mjs', import.meta.url), 'utf8')
  assert.match(source, /const stillLegacy = installedVersion === '0\.1\.37'/)
  assert.match(source, /stillLegacy \? \['--assisted-legacy-update'\] : \[\]/)
  assert.match(source, /legacy-support-sentinel\.txt/)
  assert.match(source, /assertLegacyRollbackFixture\(legacyOperationsPath, expectedLegacyDatabase\)/)
  assert.match(source, /task\('\/Query', true, taskName\)/)
  assert.match(source, /assisted legacy migration requires a separate signed-update baseline/)
})

test('native E2E cleanup never terminates a process discovered only by the listening port', async () => {
  const source = await readFile(new URL('./windows-native-install-e2e.mjs', import.meta.url), 'utf8')
  const cleanup = source.slice(source.indexOf('const cleanup = async () => {')).split(/\r?\ntry \{\r?\n/)[0]
  assert.doesNotMatch(cleanup, /taskkill|netstat|LISTENING/,
    'a local port can be reused by an unrelated process; cleanup must use only isolated tasks and captured children')
  assert.match(cleanup, /new Set\(\[taskName, legacyTaskName\]\)/)
  assert.match(source, /legacyHostProcess\.kill\(\)/,
    'directly spawned hosts retain their captured child-process handle')
})

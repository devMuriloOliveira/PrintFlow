import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'

test('setup respeita bloqueio de manutencao mesmo sem impressao confirmada', async () => {
  const setup = await fs.readFile('windows-setup/Program.cs', 'utf8')
  const guard = setup.slice(setup.indexOf('private static void EnsureNoActivePrintJobs('),
    setup.indexOf('private static void StopAgentProcesses('))

  assert.match(setup, /record SetupHealth\([^;]*bool UpdateBlocked = false[,)]/)
  assert.match(guard, /if \(health\.UpdateBlocked \|\| health\.ActivePrintJobs > 0\) throw new InvalidOperationException/)
  assert.match(guard, /if \(health is null \|\| !health\.Ok\) throw new InvalidOperationException/)
})

test('setup mantem lease entre validacao e parada e recusa host legado ou caminho divergente', async () => {
  const setup = await fs.readFile('windows-setup/Program.cs', 'utf8')
  const install = setup.slice(setup.indexOf('private static int Install('), setup.indexOf('private static void ValidateInstallerPackageBinding('))
  assert.ok(install.indexOf('maintenanceLease = AcquireMaintenanceLease(') < install.indexOf('StopTask(taskName)'))
  assert.ok(install.indexOf('maintenanceLease?.Dispose()') > install.indexOf('WaitForHealth(installedVersion'))
  const acquire = setup.slice(setup.indexOf('private static FileStream AcquireMaintenanceLease('), setup.indexOf('private static void EnsureNoActivePrintJobs('))
  assert.match(acquire, /testDataDirectory \?\? AgentLocalPaths\.ResolveDataDirectory\(\)/)
  assert.match(acquire, /requireExistingRuntime && !hosts\.Any/)
  assert.match(acquire, /gate\.MatchesRuntime\(health\.MaintenanceProtocol/)
  assert.match(acquire, /hosts\.Where\(process => !process\.HasExited\)\.Select\(process => process\.Id\)/)
  assert.doesNotMatch(acquire, /health\.(?:DataDirectory|Path)/)
  assert.match(install, /if \(!testMode && taskStopped\)/)
  assert.match(install, /if \(taskStopped\) RemoveStartupEntry/)
})

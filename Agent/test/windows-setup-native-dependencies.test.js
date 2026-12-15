import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('setup publicado abre SQLite quando distribuido somente como EXE', {
  skip: process.platform !== 'win32', timeout: 150_000
}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fila-setup-native-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const published = path.join(directory, 'publish')
  const standalone = path.join(directory, 'standalone')
  const dotnet = process.env.DOTNET_HOST_PATH || 'dotnet.exe'
  const result = spawnSync(dotnet, [
    'publish', path.resolve('windows-setup/FilaAgentSetup.csproj'),
    '--configuration', 'Release', '--runtime', 'win-x64', '--self-contained', 'true',
    '--output', published,
    '--property:FilaAgentPackagePath='
  ], { encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  await mkdir(standalone)
  const setup = path.join(standalone, 'FilaAgentSetup.exe')
  await copyFile(path.join(published, 'FilaAgentSetup.exe'), setup)
  const validation = spawnSync(setup, ['--validate-embedded-package'], {
    cwd: standalone, encoding: 'utf8', windowsHide: true, timeout: 20_000
  })
  assert.equal(validation.status, 1, validation.stderr || validation.stdout)
  assert.match(validation.stdout, /SQLite nativo validado \(\d+\.\d+\.\d+/, validation.stderr)
  // This fixture deliberately has no embedded agent package. Reaching its
  // validation proves the native load and query succeeded without sidecars.
  assert.match(validation.stderr, /Payload ZIP nao foi embutido no instalador/)
  assert.doesNotMatch(validation.stderr, /DllNotFoundException|TypeInitializationException/)
})

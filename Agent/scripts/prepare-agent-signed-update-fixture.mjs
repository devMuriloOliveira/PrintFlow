import { cp, copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compareAgentReleaseTags } from '../src/config/agentReleaseVersion.js'

// Synthetic maintenance-capable host built from the candidate's source. This is
// not the published 0.1.36 and must never replace the real 0.1.37 assisted gate.
export const fixtureVersion = '0.1.36'
export const fixturePackageArguments = [
  'package', '--output-dir', 'dist', '--api-url', 'https://api.example.invalid',
  '--package-name', 'Fila-Agent-Test-Signed-Baseline', '--installer-name', 'Fila-Agent-Test-Setup',
  '--sign-dev', '--require-persisted-certificate', '--test-package'
]

export async function copySignedUpdateFixtureSource(agentRoot, destination) {
  await mkdir(destination, { recursive: true })
  for (const directory of ['windows-host', 'windows-runtime', 'windows-setup', 'assets', 'legal']) {
    const source = path.join(agentRoot, directory)
    await cp(source, path.join(destination, directory), {
      recursive: true,
      filter: async candidate => {
        if (['bin', 'obj'].includes(path.basename(candidate))) return false
        if ((await lstat(candidate)).isSymbolicLink()) throw new Error('Fixture source must not contain links.')
        return true
      }
    })
  }
  const manifest = JSON.parse(await readFile(path.join(agentRoot, 'package.json'), 'utf8'))
  if (compareAgentReleaseTags(`agent-v${manifest.version}`, `agent-v${fixtureVersion}`) <= 0) {
    throw new Error('Candidate must be newer than the synthetic fixture.')
  }
  await writeFile(path.join(destination, 'package.json'), JSON.stringify({ ...manifest, version: fixtureVersion }, null, 2) + '\n')
}

async function main() {
  if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' ||
      process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw new Error('Signed fixture packaging requires a disposable GitHub-hosted Windows runner.')
  }
  const agentRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const output = path.join(agentRoot, 'dist', 'signed-update-fixture')
  await mkdir(output, { recursive: true })
  const source = await mkdtemp(path.join(output, 'source-'))
  try {
    await copySignedUpdateFixtureSource(agentRoot, source)
    const tool = path.join(agentRoot, 'windows-release-tool', 'bin', 'Release', 'net8.0', 'FilaAgent.ReleaseTool.dll')
    const result = spawnSync('dotnet.exe', [tool, ...fixturePackageArguments], {
      cwd: source, stdio: 'inherit', windowsHide: true,
      env: { ...process.env, FILA_AGENT_RELEASE_TAG: '' }
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Signed fixture package failed (${result.status}).`)
    for (const asset of ['Fila-Agent-Test-Setup.exe', 'Fila-Agent-Test-Signed-Baseline.zip']) {
      await copyFile(path.join(source, 'dist', asset), path.join(output, asset))
    }
    await writeFile(path.join(output, 'SYNTHETIC-BASELINE.json'), JSON.stringify({
      synthetic: true, version: fixtureVersion, sourceCommit: process.env.GITHUB_SHA,
      purpose: 'SignedUpdateService mechanics from candidate source; not a published legacy release.',
      signingRequired: true, publishable: false
    }, null, 2) + '\n')
  } finally {
    // The exact directory is generated above within the dedicated fixture path.
    if (path.dirname(source) !== output || !path.basename(source).startsWith('source-')) {
      throw new Error('Refusing fixture cleanup outside its generated source directory.')
    }
    await rm(source, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main()

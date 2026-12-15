import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const workflow = await readFile(new URL('../../.github/workflows/agent-release.yml', import.meta.url), 'utf8')
const projectPath = path.resolve('windows-release-tool/FilaAgent.ReleaseTool.csproj')
const toolPath = path.resolve('windows-release-tool/bin/Release/net8.0/FilaAgent.ReleaseTool.dll')
const dotnet = process.env.DOTNET_HOST_PATH || (process.platform === 'win32' ? 'dotnet.exe' : 'dotnet')

test('checkout usa a tag explicita e valida a origem antes de empacotar', () => {
  assert.match(workflow, /uses: actions\/checkout@v4\s+with:\s+ref: refs\/tags\/\$\{\{ env\.FILA_AGENT_RELEASE_TAG \}\}\s+fetch-depth: 0/)
  assert.match(workflow, /FilaAgent\.ReleaseTool\.dll verify-release-source \|\| exit \/b 1/)
  assert.ok(workflow.indexOf('verify-release-source') < workflow.indexOf(' validate-release'))
  assert.ok(workflow.indexOf('verify-release-source') < workflow.indexOf('Build package and prepare'))
})

test('verificacao exercita HEAD e tags reais em repositorio isolado', async t => {
  const build = spawnSync(dotnet, ['build', projectPath, '--configuration', 'Release', '--no-restore'], {
    encoding: 'utf8', windowsHide: true, timeout: 30000
  })
  assert.equal(build.status, 0, build.stderr || build.stdout)
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fila-release-source-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git('init')
  await writeFile(path.join(directory, 'fixture.txt'), 'first commit')
  git('add', 'fixture.txt')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture')
  const firstCommit = git('rev-parse', 'HEAD')
  git('tag', 'agent-v1.2.3')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'tag', '-a', 'agent-v1.2.4', '-m', 'fixture')
  const verify = (tag, event = 'workflow_dispatch', sha = firstCommit) => spawnSync(
    dotnet, [toolPath, 'verify-release-source'],
    { cwd: directory, encoding: 'utf8', windowsHide: true, env: { ...process.env,
      FILA_AGENT_RELEASE_TAG: tag, GITHUB_EVENT_NAME: event, GITHUB_SHA: sha } }
  )
  for (const tag of ['agent-v1.2.3', 'agent-v1.2.4']) {
    const result = verify(tag)
    assert.equal(result.status, 0, result.stderr)
  }
  assert.equal(verify('agent-v1.2.4', 'push').status, 0)
  assert.notEqual(verify('agent-v1.2.4', 'push', '0'.repeat(40)).status, 0)
  assert.notEqual(verify('agent-v9.9.9').status, 0)
  assert.notEqual(verify('main').status, 0)
  await writeFile(path.join(directory, 'fixture.txt'), 'second commit')
  git('add', 'fixture.txt')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'later commit')
  const mismatch = verify('agent-v1.2.3')
  assert.notEqual(mismatch.status, 0)
  assert.match(mismatch.stderr, /HEAD diverge/)
})

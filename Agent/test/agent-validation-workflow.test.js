import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const workflowPath = new URL('../../.github/workflows/agent-validation.yml', import.meta.url)
const foldedCommands = workflow => [...workflow.matchAll(/^        run: >-\r?\n((?:          .*(?:\r?\n|$))+)/gm)]
  .map(match => match[1].trim().replace(/\s+/g, ' '))

test('step CMD retorna do npm e executa ambas as suites; falha no npm interrompe o step', {
  skip: process.platform !== 'win32'
}, async () => {
  const workflow = await readFile(workflowPath, 'utf8')
  const step = workflow.match(/- name: Install dependencies and test Agent\r?\n[\s\S]*?        run: \|\r?\n((?:          .*(?:\r?\n|$))+)/)?.[1]
  assert.ok(step, 'dependency and test step must exist')
  const commands = step.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  assert.equal(commands.length, 4)
  assert.match(commands[2], /^dotnet run --project windows-runtime-tests\\FilaAgent\.Runtime\.ContractTests\.csproj --configuration Release \|\| exit \/b 1$/)
  assert.match(commands[3], /^dotnet run --project windows-maintenance-tests\\FilaAgent\.Maintenance\.ContractTests\.csproj --configuration Release \|\| exit \/b 1$/)
  const fixtureDir = await mkdtemp(path.join(tmpdir(), 'fila-agent-workflow-cmd-'))
  try {
    await writeFile(path.join(fixtureDir, 'npm.cmd'), '@echo off\r\necho npm:%*\r\nexit /b %FILA_TEST_NPM_EXIT%\r\n')
    // Replace only suite processes with external Node markers; retain the actual
    // npm commands and CMD control flow from the workflow under test.
    const instrumented = commands.map((command, index) => index < 2 ? command
      : `"${process.execPath}" -e "console.log('suite:${index === 2 ? 'runtime' : 'maintenance'}')" || exit /b 1`)
    const batchPath = path.join(fixtureDir, 'step.cmd')
    await writeFile(batchPath, `@echo off\r\n${instrumented.join('\r\n')}\r\n`)
    for (const npmExit of ['0', '7']) {
      const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', batchPath], {
        cwd: fixtureDir,
        encoding: 'utf8',
        env: { ...process.env, FILA_TEST_NPM_EXIT: npmExit }
      })
      assert.ifError(result.error)
      assert.equal(result.status, npmExit === '0' ? 0 : 1, result.stderr)
      assert.deepEqual(result.stdout.trim().split(/\r?\n/), npmExit === '0'
        ? ['npm:ci --omit=dev', 'npm:test', 'suite:runtime', 'suite:maintenance']
        : ['npm:ci --omit=dev'])
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true })
  }
})

test('validacao do Agent permite push apenas na feature/Alex e execucao manual sem permissao de publicacao', async () => {
  const workflow = await readFile(workflowPath, 'utf8')
  assert.match(workflow, /^on:\s*\n  workflow_dispatch:/m)
  assert.match(workflow, /^  push:\r?\n    branches:\r?\n      - 'feature\/Alex'\r?\n/m)
  assert.doesNotMatch(workflow, /^  (?:pull_request|pull_request_target|schedule|workflow_run):/m)
  assert.match(workflow, /if: github\.event_name == 'workflow_dispatch' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/feature\/Alex'\)/)
  assert.match(workflow, /if not "%GITHUB_EVENT_NAME%"=="workflow_dispatch" if not "%GITHUB_EVENT_NAME%"=="push" exit \/b 1/)
  assert.match(workflow, /if "%GITHUB_EVENT_NAME%"=="push" if not "%GITHUB_REF%"=="refs\/heads\/feature\/Alex" exit \/b 1/)
  assert.match(workflow, /^permissions:\s*\n  contents: read\s*\n/m)
  assert.doesNotMatch(workflow, /contents: write|self-hosted|publish-release|gh release (?:create|upload|edit)|git (?:push|tag)/)
  assert.match(workflow, /runs-on: windows-latest/)
  assert.match(workflow, /RUNNER_ENVIRONMENT%"=="github-hosted"/)
  assert.match(workflow, /GITHUB_ACTIONS%"=="true"/)
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/)
  assert.match(workflow, /persist-credentials: false/)
})

test('validacao exige exatamente 0.1.37 e nao pula E2E se o download falhar', async () => {
  const workflow = await readFile(workflowPath, 'utf8')
  assert.match(workflow, /FILA_AGENT_UPGRADE_BASELINE_TAG: 'agent-v0\.1\.37'/)
  assert.match(workflow, /gh release download %FILA_AGENT_UPGRADE_BASELINE_TAG% --repo %GITHUB_REPOSITORY% --pattern Fila-Agent-Setup\.exe --pattern Fila-Agent-Windows\.zip --dir dist\\upgrade-baseline \|\| exit \/b 1/)
  assert.doesNotMatch(workflow, /prepare-agent-upgrade-baseline|continue-on-error|available ==|if:.*upgrade-baseline/)
  assert.equal(foldedCommands(workflow)[0], 'node test\\windows-native-install-e2e.mjs dist\\Fila-Agent-Setup.exe dist\\Fila-Agent-Windows.zip dist\\upgrade-baseline\\Fila-Agent-Setup.exe dist\\upgrade-baseline\\Fila-Agent-Windows.zip 0.1.37')
})

test('assinatura usa identidade existente e prepara apenas metadados locais antes do E2E', async () => {
  const workflow = await readFile(workflowPath, 'utf8')
  assert.match(workflow, /package --output-dir dist --api-url https:\/\/api\.example\.invalid --sign-dev --require-persisted-certificate \|\| exit \/b 1/)
  assert.match(workflow, /FILA_AGENT_DEV_CERT_PFX_BASE64: \$\{\{ secrets\.FILA_AGENT_DEV_CERT_PFX_BASE64 \|\| secrets\.PRINTFLOW_AGENT_DEV_CERT_PFX_BASE64 \}\}/)
  assert.match(workflow, /FILA_AGENT_DEV_CERT_PASSWORD: \$\{\{ secrets\.FILA_AGENT_DEV_CERT_PASSWORD \|\| secrets\.PRINTFLOW_AGENT_DEV_CERT_PASSWORD \}\}/)
  assert.doesNotMatch(workflow, /New-SelfSignedCertificate|upload-artifact|echo %FILA_AGENT_DEV_CERT/)
  const agentTestCommand = workflow.indexOf('call npm.cmd test || exit /b 1')
  assert.ok(agentTestCommand >= 0 && agentTestCommand < workflow.indexOf(' package --output-dir'))
  assert.ok(workflow.indexOf(' prepare-release --tag') < workflow.indexOf('node test\\windows-native-install-e2e.mjs'))
  const signingStep = workflow.slice(workflow.indexOf('      - name: Build signed validation package'), workflow.indexOf('      - name: Download exact 0.1.37 baseline'))
  assert.match(signingStep, /secrets\.FILA_AGENT_DEV_CERT_PFX_BASE64/)
  const e2eStart = workflow.indexOf('      - name: Exercise installed 0.1.37 upgrade and rollback')
  const e2eStep = workflow.slice(e2eStart, workflow.indexOf('\n      - name:', e2eStart + 1))
  assert.doesNotMatch(e2eStep, /secrets\.|GH_TOKEN:/)
})

test('os dois workflows exigem E2E assistido e automatico assinado em instalacoes separadas', async () => {
  for (const name of ['agent-validation.yml', 'agent-release.yml']) {
    const workflow = await readFile(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8')
    assert.match(workflow, /node scripts\\prepare-agent-signed-update-fixture\.mjs \|\| exit \/b 1/)
    const commands = foldedCommands(workflow)
    assert.equal(commands.length, 2, 'both isolated E2E gates are required')
    assert.equal(commands[1], 'node test\\windows-native-install-e2e.mjs dist\\Fila-Agent-Setup.exe dist\\Fila-Agent-Windows.zip dist\\signed-update-fixture\\Fila-Agent-Test-Setup.exe dist\\signed-update-fixture\\Fila-Agent-Test-Signed-Baseline.zip 0.1.36 dist')
    const signedStep = workflow.slice(workflow.indexOf('      - name: Exercise signed automatic update from synthetic maintenance baseline'))
    assert.doesNotMatch(signedStep, /continue-on-error|if:.*upgrade-baseline/)
    if (name === 'agent-release.yml') {
      assert.ok(commands[0].endsWith('dist\\upgrade-baseline\\Fila-Agent-Windows.zip ${{ steps.upgrade-baseline.outputs.version }}'))
      assert.ok(workflow.indexOf('Exercise signed automatic update') < workflow.indexOf('Publish Early Access release'))
      assert.match(workflow, /if not "\$\{\{ steps\.upgrade-baseline\.outputs\.available \}\}"=="true" exit \/b 1/)
    }
  }
})

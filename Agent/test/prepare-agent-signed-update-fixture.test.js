import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { copySignedUpdateFixtureSource, fixturePackageArguments, fixtureVersion } from '../scripts/prepare-agent-signed-update-fixture.mjs'

test('baseline sintetica copia somente fontes necessarias e preserva versao original', async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'fila-signed-fixture-test-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const source = path.join(temporary, 'Agent')
  const destination = path.join(temporary, 'fixture')
  await mkdir(source)
  await writeFile(path.join(source, 'package.json'), JSON.stringify({ name: 'fila-agent', version: '0.1.38' }))
  for (const directory of ['windows-host', 'windows-runtime', 'windows-setup', 'assets', 'legal']) {
    await mkdir(path.join(source, directory, 'obj'), { recursive: true })
    await writeFile(path.join(source, directory, 'source.txt'), 'source')
    await writeFile(path.join(source, directory, 'obj', 'stale.txt'), 'stale')
  }
  await mkdir(path.join(source, 'certs'))
  await writeFile(path.join(source, 'certs', 'private.pfx'), 'do not copy')
  await copySignedUpdateFixtureSource(source, destination)
  assert.equal(JSON.parse(await readFile(path.join(source, 'package.json'))).version, '0.1.38')
  assert.equal(JSON.parse(await readFile(path.join(destination, 'package.json'))).version, fixtureVersion)
  assert.equal(fixtureVersion, '0.1.36')
  assert.equal(await readFile(path.join(destination, 'windows-host', 'source.txt'), 'utf8'), 'source')
  await assert.rejects(readFile(path.join(destination, 'windows-host', 'obj', 'stale.txt')), { code: 'ENOENT' })
  await assert.rejects(readFile(path.join(destination, 'certs', 'private.pfx')), { code: 'ENOENT' })
})

test('pacote sintetico exige assinatura persistida e nomes de teste sem preparar publicacao', () => {
  assert.ok(fixturePackageArguments.includes('--sign-dev'))
  assert.ok(fixturePackageArguments.includes('--require-persisted-certificate'))
  assert.ok(fixturePackageArguments.includes('--test-package'))
  assert.ok(fixturePackageArguments.includes('Fila-Agent-Test-Setup'))
  assert.ok(fixturePackageArguments.includes('Fila-Agent-Test-Signed-Baseline'))
  assert.ok(!fixturePackageArguments.includes('prepare-release'))
  assert.ok(!fixturePackageArguments.includes('publish-release'))
})

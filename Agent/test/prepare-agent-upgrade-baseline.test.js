import assert from 'node:assert/strict'
import test from 'node:test'
import { selectAgentUpgradeBaseline } from '../scripts/prepare-agent-upgrade-baseline.mjs'

const releases = (...tags) => tags.map(tagName => ({ tagName, isDraft: false, isPrerelease: false }))

test('upgrade ignora versoes de rascunho e pre-release mesmo com tag numerica', () => {
  assert.equal(selectAgentUpgradeBaseline([
    { tagName: 'agent-v0.1.37', isDraft: false, isPrerelease: false },
    { tagName: 'agent-v0.1.38', isDraft: true, isPrerelease: false },
    { tagName: 'agent-v0.1.39', isDraft: false, isPrerelease: true },
    { tagName: 'agent-v0.1.39' }
  ], 'agent-v0.1.40'), 'agent-v0.1.37')
})

test('upgrade prioriza 0.1.37 mesmo quando a baseline antiga 0.1.34 existe', () => {
  assert.equal(selectAgentUpgradeBaseline(releases(
    'agent-v0.1.34', 'agent-v0.1.38', 'agent-v0.1.36', 'agent-v0.1.37'
  ), 'agent-v0.1.38'), 'agent-v0.1.37')
})

test('upgrade compara versoes numericamente e ignora releases atuais, futuras e tags invalidas', () => {
  assert.equal(selectAgentUpgradeBaseline(releases(
    'agent-v0.2.0', 'agent-v0.1.9', 'agent-v0.1.100', 'agent-v0.1.99',
    'agent-v0.1.98-beta.1', 'v0.1.98', 'agent-v0.1.10'
  ), 'agent-v0.1.100'), 'agent-v0.1.99')
})

test('upgrade usa a maior release anterior disponivel quando 0.1.37 nao existe', () => {
  assert.equal(selectAgentUpgradeBaseline(releases(
    'agent-v0.1.34', 'agent-v0.1.35', 'agent-v0.1.33'
  ), 'agent-v0.1.38'), 'agent-v0.1.35')
  assert.equal(selectAgentUpgradeBaseline(releases('agent-v0.1.34'), 'agent-v0.1.38'), 'agent-v0.1.34')
})

test('upgrade nao seleciona baseline quando nao existe release anterior', () => {
  assert.equal(selectAgentUpgradeBaseline([], 'agent-v0.1.38'), undefined)
  assert.equal(selectAgentUpgradeBaseline(releases(
    'agent-v0.1.38', 'agent-v0.1.39', 'agent-v0.1.37-beta.1', 'other-v0.1.34'
  ), 'agent-v0.1.38'), undefined)
})

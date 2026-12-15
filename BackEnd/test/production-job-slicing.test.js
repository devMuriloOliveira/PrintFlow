import test from 'node:test'
import assert from 'node:assert/strict'

import { readAgentSlicingHeader } from '../src/routes/agents.js'
import { resolvePrintProfileForSlicing } from '../src/services/printValidation.js'
import { markPlateSlicerProfile, markSinglePlateSlicerProfile, normalizeSlicingArtifact, recordProductionJobSlicingArtifact, resolvePrintProfileForSlicedArtifact } from '../src/services/productionJobSlicing.js'

test('receita para slicing usa camada e infill validados no produto legado', () => {
  const product = { layer_height: '0.28', infill: '25', print_profile: { layerHeightMm: 0.2, infillPercent: 15, support: false } }
  assert.deepEqual(resolvePrintProfileForSlicing(product), { layerHeightMm: 0.28, infillPercent: 25, support: false })
  assert.deepEqual(product.print_profile, { layerHeightMm: 0.2, infillPercent: 15, support: false })
  assert.deepEqual(resolvePrintProfileForSlicing({ layer_height: 0, infill: null, print_profile: { layerHeightMm: 0.16, infillPercent: 18 } }), { layerHeightMm: 0.16, infillPercent: 18 })
})

test('Production Job com artefato de slicing inicia na placa unica exportada', () => {
  const profileId = markSinglePlateSlicerProfile('bambu-a1-mini-pla-basic')
  const sliced = resolvePrintProfileForSlicedArtifact({ plate: 2, plateIndex: 2, param: 'Metadata/plate_2.gcode', useAms: true }, true, profileId)
  assert.equal(profileId, 'bambu-a1-mini-pla-basic-single-plate-v1')
  assert.equal(sliced.plate, 1)
  assert.equal(sliced.plateIndex, 1)
  assert.equal(sliced.param, 'Metadata/plate_1.gcode')
  assert.equal(sliced.useAms, true)
  assert.deepEqual(resolvePrintProfileForSlicedArtifact({ plate: 2 }, false, profileId), { plate: 2 })
  assert.deepEqual(resolvePrintProfileForSlicedArtifact({ plate: 2 }, true, 'bambu-a1-mini-pla-basic'), { plate: 2 })
})

test('receita valida placa explicita do inventario e infere somente inventario sem ambiguidade', () => {
  const plates = [{ index: 2, name: 'Tampa' }, { index: 4, name: 'Corpo' }]
  assert.deepEqual(resolvePrintProfileForSlicing({ print_file_hash: 'inventory-hash', print_profile: { plateOptions: plates, plateInventoryHash: 'inventory-hash', plateIndex: 4 } }), {
    plateOptions: plates,
    plateInventoryHash: 'inventory-hash',
    plateIndex: 4
  })
  assert.deepEqual(resolvePrintProfileForSlicing({ print_file_hash: 'single-hash', print_profile: { plateOptions: [{ index: 2, name: 'Tampa' }], plateInventoryHash: 'single-hash' } }), {
    plateOptions: [{ index: 2, name: 'Tampa' }],
    plateInventoryHash: 'single-hash',
    plateIndex: 2
  })
  assert.throws(
    () => resolvePrintProfileForSlicing({ print_file_hash: 'inventory-hash', print_profile: { plateOptions: plates, plateInventoryHash: 'inventory-hash' } }),
    /selecione uma placa/i
  )
  assert.throws(
    () => resolvePrintProfileForSlicing({ print_file_hash: 'inventory-hash', print_profile: { plateOptions: plates, plateInventoryHash: 'inventory-hash', plateIndex: 3 } }),
    /nao pertence ao inventario/i
  )
})

test('bloqueia inventario e selecao de placa vinculados a outro arquivo', () => {
  const profile = { plateOptions: [{ index: 1, name: 'Corpo' }, { index: 2, name: 'Tampa' }], plateIndex: 2, plateInventoryHash: 'old-hash' }
  assert.throws(
    () => resolvePrintProfileForSlicing({ print_file_hash: 'new-hash', print_profile: profile }),
    /nao corresponde ao arquivo atual/i
  )
  assert.throws(
    () => resolvePrintProfileForSlicing({ print_file_hash: 'new-hash', print_profile: { plateIndex: 2, plateInventoryHash: 'old-hash' } }),
    /pertence a outro arquivo/i
  )
})

test('perfil do artefato preserva placa 2 no inicio mesmo se receita atual divergir', () => {
  const profileId = markPlateSlicerProfile('bambu-a1-mini-pla-basic', 2)
  assert.equal(profileId, 'bambu-a1-mini-pla-basic-plate-2-v1')
  assert.deepEqual(
    resolvePrintProfileForSlicedArtifact({ plate: 1, plateIndex: 1, param: 'Metadata/plate_1.gcode' }, true, profileId),
    { plate: 2, plateIndex: 2, param: 'Metadata/plate_2.gcode' }
  )
  assert.deepEqual(
    resolvePrintProfileForSlicedArtifact({ plate: 2 }, true, 'bambu-a1-mini-pla-basic-single-plate-v1'),
    { plate: 1, plateIndex: 1, param: 'Metadata/plate_1.gcode' }
  )
})

test('perfil longo preserva o marcador da placa ao registrar e iniciar artefato', () => {
  const profileId = markPlateSlicerProfile('x'.repeat(120), 12)
  assert.equal(profileId.length, 120)
  assert.match(profileId, /-plate-12-v1$/)
  const normalized = normalizeSlicingArtifact({ ...payload, profileId: `${'x'.repeat(120)}-plate-12-v1` })
  assert.equal(normalized.profileId.length, 120)
  assert.equal(resolvePrintProfileForSlicedArtifact({ plateIndex: 1 }, true, normalized.profileId).plateIndex, 12)
  assert.match(markSinglePlateSlicerProfile('x'.repeat(120)), /-single-plate-v1$/)
  assert.equal(normalizeSlicingArtifact({ ...payload, profileId: 'x'.repeat(125) }).profileId, 'x'.repeat(120))
})

const payload = {
  idempotencyKey: 'slice-job-88-v1',
  profileId: 'bambu-p1s-0.4',
  profileVersion: '2.4.2',
  estimatedPrintSeconds: 3600,
  estimatedFilamentGrams: 22.5,
  artifact: {
    name: 'job-88.gcode',
    storageKey: 'tenant-a/job-88/hash.gcode',
    hash: 'a'.repeat(64),
    format: 'gcode',
    sizeBytes: 1234
  }
}

test('cabecalhos novos do Agent tem precedencia e aceitam fallback de transicao', () => {
  assert.equal(readAgentSlicingHeader({
    'x-agent-file-name': 'fila-job.gcode',
    'x-printflow-file-name': 'legacy-job.gcode'
  }, 'file-name'), 'fila-job.gcode')
  assert.equal(readAgentSlicingHeader({
    'x-agent-file-name': ' ',
    'x-printflow-file-name': 'legacy-job.gcode'
  }, 'file-name'), 'legacy-job.gcode')
  assert.equal(readAgentSlicingHeader({ 'x-agent-file-name': 'fila-job.gcode' }, 'file-name'), 'fila-job.gcode')
})

test('artefato de slicing exige G-code, hash e perfil versionado', () => {
  const normalized = normalizeSlicingArtifact(payload)
  assert.equal(normalized.artifact.format, 'gcode')
  assert.equal(normalized.estimatedFilamentGrams, 22.5)
  assert.throws(() => normalizeSlicingArtifact({ ...payload, artifact: { ...payload.artifact, format: '3mf' } }), /Artefato/)
  assert.throws(() => normalizeSlicingArtifact({ ...payload, profileVersion: '' }), /Perfil/)
})

test('slicing do Agent vincula um unico artefato ao Production Job', async () => {
  const state = { artifact: null, updates: 0 }
  const client = {
    async query(sql, params) {
      if (sql.includes('from print_jobs j')) {
        return { rowCount: 1, rows: [{ id: 88, status: 'queued', slicing_artifact_sha256: state.artifact?.hash || null, slicing_artifact_storage_key: state.artifact?.storageKey || null, slicer_profile_id: state.artifact?.profileId || null }] }
      }
      if (sql.includes('update print_jobs')) {
        state.updates += 1
        state.artifact = { hash: params[7], storageKey: params[4], profileId: params[2] }
        return { rowCount: 1, rows: [] }
      }
      throw new Error(`SQL inesperado: ${sql}`)
    }
  }

  const first = await recordProductionJobSlicingArtifact({ client, tenantId: 'tenant-a', agentId: 7, printJobId: 88, payload })
  const retry = await recordProductionJobSlicingArtifact({ client, tenantId: 'tenant-a', agentId: 7, printJobId: 88, payload })
  assert.equal(first.idempotent, false)
  assert.equal(retry.idempotent, true)
  assert.equal(state.updates, 1)
})

test('repeticao do mesmo artefato nao aceita uma placa diferente no perfil', async () => {
  const client = {
    async query(sql) {
      assert.match(sql, /from print_jobs j/i)
      return { rowCount: 1, rows: [{
        id: 88, status: 'queued', slicing_artifact_sha256: payload.artifact.hash,
        slicing_artifact_storage_key: payload.artifact.storageKey,
        slicer_profile_id: 'bambu-a1-mini-pla-basic-plate-1-v1'
      }] }
    }
  }
  await assert.rejects(
    recordProductionJobSlicingArtifact({ client, tenantId: 'tenant-a', agentId: 7, printJobId: 88,
      payload: { ...payload, profileId: 'bambu-a1-mini-pla-basic-plate-2-v1' } }),
    (error) => error.statusCode === 409 && /placa/i.test(error.message)
  )
  const samePlate = await recordProductionJobSlicingArtifact({ client, tenantId: 'tenant-a', agentId: 7, printJobId: 88,
    payload: { ...payload, profileId: 'bambu-a1-mini-pla-basic-single-plate-v1' } })
  assert.equal(samePlate.idempotent, true)
  const legacy = await recordProductionJobSlicingArtifact({ client, tenantId: 'tenant-a', agentId: 7, printJobId: 88, payload })
  assert.equal(legacy.idempotent, true)
})

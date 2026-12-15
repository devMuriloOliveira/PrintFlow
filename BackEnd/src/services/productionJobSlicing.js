const text = (value, max = 160) => String(value || '').trim().slice(0, max)
const SINGLE_PLATE_PROFILE_SUFFIX = '-single-plate-v1'

const plateIndexFromProfile = (profileId) => {
  const id = String(profileId || '')
  if (id.endsWith(SINGLE_PLATE_PROFILE_SUFFIX)) return 1
  const index = Number(id.match(/-plate-(\d+)-v1$/)?.[1] || 0)
  return Number.isSafeInteger(index) && index > 0 ? index : null
}

const boundedProfileId = (value) => {
  const id = String(value || '').trim()
  const suffix = id.match(/-(?:single-plate|plate-\d+)-v1$/)?.[0]
  if (suffix && suffix.length < 120 && plateIndexFromProfile(id) != null) {
    return `${id.slice(0, -suffix.length).slice(0, 120 - suffix.length)}${suffix}`
  }
  return id.slice(0, 120)
}

const metric = (value, max) => {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 && number <= max ? number : null
}

export const resolvePrintProfileForSlicedArtifact = (profile, hasSlicedArtifact, slicerProfileId) => {
  const source = profile && typeof profile === 'object' && !Array.isArray(profile) ? profile : {}
  const plateFromArtifact = plateIndexFromProfile(slicerProfileId)
  return hasSlicedArtifact && Number.isSafeInteger(plateFromArtifact) && plateFromArtifact > 0
    ? { ...source, plate: plateFromArtifact, plateIndex: plateFromArtifact, param: `Metadata/plate_${plateFromArtifact}.gcode` }
    : source
}

export const markSinglePlateSlicerProfile = (profileId) => {
  const id = String(profileId || '').trim()
  if (!id) throw new Error('Perfil de slicing obrigatorio.')
  return boundedProfileId(id.endsWith(SINGLE_PLATE_PROFILE_SUFFIX) ? id : `${id}${SINGLE_PLATE_PROFILE_SUFFIX}`)
}

export const markPlateSlicerProfile = (profileId, plateIndex) => {
  const id = String(profileId || '').trim().replace(/-(?:single-plate|plate-\d+)-v1$/, '')
  const index = Number(plateIndex)
  if (!id) throw new Error('Perfil de slicing obrigatorio.')
  if (!Number.isSafeInteger(index) || index < 1) throw new Error('Indice da placa fatiada invalido.')
  return boundedProfileId(`${id}-plate-${index}-v1`)
}

export const normalizeSlicingArtifact = (payload = {}) => {
  const artifact = payload.artifact || {}
  const profileId = boundedProfileId(payload.profileId)
  const profileVersion = text(payload.profileVersion, 80)
  const idempotencyKey = text(payload.idempotencyKey, 160)
  const name = text(artifact.name, 180)
  const storageKey = text(artifact.storageKey, 500)
  const hash = text(artifact.hash, 64).toLowerCase()
  const format = text(artifact.format, 12).toLowerCase()
  const sizeBytes = Number(artifact.sizeBytes)

  if (!idempotencyKey) throw new Error('idempotencyKey obrigatoria.')
  if (!profileId || !profileVersion) throw new Error('Perfil de slicing obrigatorio.')
  if (!name || !storageKey || !/^[a-f0-9]{64}$/.test(hash) || format !== 'gcode' || !Number.isInteger(sizeBytes) || sizeBytes <= 0) {
    throw new Error('Artefato de slicing invalido.')
  }

  return {
    idempotencyKey,
    profileId,
    profileVersion,
    artifact: { name, storageKey, hash, format, sizeBytes },
    estimatedPrintSeconds: metric(payload.estimatedPrintSeconds, 365 * 24 * 3600),
    estimatedFilamentGrams: metric(payload.estimatedFilamentGrams, 100000),
    estimatedFilamentMillimeters: metric(payload.estimatedFilamentMillimeters, 10000000)
  }
}

export const recordProductionJobSlicingArtifact = async ({ client, tenantId, agentId, printJobId, payload }) => {
  const slicing = normalizeSlicingArtifact(payload)
  const result = await client.query(
    `select j.id, j.status, j.slicing_artifact_sha256, j.slicing_artifact_storage_key, j.slicer_profile_id
       from print_jobs j
       join agent_printers ap on ap.id = j.agent_printer_id and ap.tenant_id = j.tenant_id
      where j.tenant_id = $1 and j.id = $2 and ap.agent_id = $3
      for update`,
    [tenantId, printJobId, agentId]
  )
  if (!result.rowCount) return null

  const job = result.rows[0]
  if (job.slicing_artifact_sha256) {
    if (String(job.slicing_artifact_sha256).toLowerCase() === slicing.artifact.hash && String(job.slicing_artifact_storage_key || '') === slicing.artifact.storageKey) {
      const recordedPlate = plateIndexFromProfile(job.slicer_profile_id)
      const requestedPlate = plateIndexFromProfile(slicing.profileId)
      if (recordedPlate != null && requestedPlate != null && recordedPlate !== requestedPlate) {
        const conflict = new Error('Artefato ja registrado para outra placa de impressao.')
        conflict.statusCode = 409
        throw conflict
      }
      return { idempotent: true, artifact: slicing.artifact }
    }
    const conflict = new Error('Production Job ja possui outro artefato de slicing.')
    conflict.statusCode = 409
    throw conflict
  }
  if (!['queued', 'awaiting_confirmation'].includes(String(job.status || ''))) {
    const conflict = new Error('Production Job nao aceita slicing neste status.')
    conflict.statusCode = 409
    throw conflict
  }

  await client.query(
    `update print_jobs
        set slicer_profile_id = $3,
            slicer_profile_version = $4,
            slicing_artifact_storage_key = $5,
            slicing_artifact_name = $6,
            slicing_artifact_format = $7,
            slicing_artifact_sha256 = $8,
            slicing_artifact_size_bytes = $9,
            estimated_print_seconds = coalesce($10::numeric, estimated_print_seconds),
            estimated_filament_grams = coalesce($11::numeric, estimated_filament_grams),
            estimated_filament_millimeters = coalesce($12::numeric, estimated_filament_millimeters),
            slicing_recorded_at = now(),
            updated_at = now()
      where tenant_id = $1 and id = $2`,
    [tenantId, printJobId, slicing.profileId, slicing.profileVersion,
      slicing.artifact.storageKey, slicing.artifact.name, slicing.artifact.format,
      slicing.artifact.hash, slicing.artifact.sizeBytes,
      slicing.estimatedPrintSeconds, slicing.estimatedFilamentGrams, slicing.estimatedFilamentMillimeters]
  )
  return { idempotent: false, artifact: slicing.artifact }
}

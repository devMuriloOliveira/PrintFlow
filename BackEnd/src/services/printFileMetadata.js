import fs from 'node:fs/promises'
import zlib from 'node:zlib'

const number =
  (value) => {
    const parsed =
      Number(
        String(value || '')
          .replace(',', '.')
          .replace(/[^\d.-]/g, '')
      )

    return Number.isFinite(parsed)
      ? parsed
      : 0
  }

const roundMm =
  (value) =>
    Math.round(
      Number(value || 0) *
        10
    ) /
    10

const compactDimensions =
  (dimensions) => {
    if (
      !dimensions ||
      dimensions.x <= 0 ||
      dimensions.y <= 0 ||
      dimensions.z <= 0
    ) {
      return ''
    }

    return `${roundMm(dimensions.x)} x ${roundMm(dimensions.y)} x ${roundMm(dimensions.z)}`
  }

const unitFactor = {
  micron:
    0.001,
  millimeter:
    1,
  centimeter:
    10,
  inch:
    25.4,
  foot:
    304.8,
  meter:
    1000
}

const zipEntries =
  (buffer) => {
    const entries = []
    let eocd = -1

    for (
      let index = buffer.length - 22;
      index >= 0 &&
        index >= buffer.length - 66000;
      index -= 1
    ) {
      if (
        buffer.readUInt32LE(index) ===
        0x06054b50
      ) {
        eocd = index
        break
      }
    }

    if (eocd < 0) return entries

    const totalEntries =
      buffer.readUInt16LE(
        eocd + 10
      )

    let offset =
      buffer.readUInt32LE(
        eocd + 16
      )

    for (let index = 0; index < totalEntries; index += 1) {
      if (
        buffer.readUInt32LE(offset) !==
        0x02014b50
      ) {
        break
      }

      const method =
        buffer.readUInt16LE(
          offset + 10
        )

      const compressedSize =
        buffer.readUInt32LE(
          offset + 20
        )

      const nameLength =
        buffer.readUInt16LE(
          offset + 28
        )

      const extraLength =
        buffer.readUInt16LE(
          offset + 30
        )

      const commentLength =
        buffer.readUInt16LE(
          offset + 32
        )

      const localOffset =
        buffer.readUInt32LE(
          offset + 42
        )

      const name =
        buffer
          .subarray(
            offset + 46,
            offset + 46 + nameLength
          )
          .toString('utf8')

      if (
        buffer.readUInt32LE(localOffset) ===
        0x04034b50
      ) {
        const localNameLength =
          buffer.readUInt16LE(
            localOffset + 26
          )

        const localExtraLength =
          buffer.readUInt16LE(
            localOffset + 28
          )

        const dataStart =
          localOffset +
          30 +
          localNameLength +
          localExtraLength

        const compressed =
          buffer.subarray(
            dataStart,
            dataStart + compressedSize
          )

        let content = null

        if (method === 0) {
          content = compressed
        } else if (method === 8) {
          content =
            zlib.inflateRawSync(
              compressed
            )
        }

        if (content) {
          entries.push({
            name,
            content
          })
        }
      }

      offset +=
        46 +
        nameLength +
        extraLength +
        commentLength
    }

    return entries
  }

const metadataNumber =
  (text, patterns) => {
    for (const pattern of patterns) {
      const match =
        text.match(pattern)

      if (match) {
        const value =
          number(
            match[1]
          )

        if (value > 0) return value
      }
    }

    return 0
  }

const metadataMaterial =
  (text) => {
    const match =
      text.match(
        /(?:filament_type|filament_settings_id|material)\s*[=:]\s*["']?([a-z0-9 _+-]+)/i
      )

    return match
      ? match[1].trim().split(/\s+/)[0].toUpperCase()
      : ''
  }

const profileFromText =
  (text) => ({
    layerHeightMm:
      metadataNumber(
        text,
        [
          /layer_height\s*[=:]\s*([\d.,]+)/i,
          /layer height\s*[=:]\s*([\d.,]+)/i
        ]
      ),

    infillPercent:
      metadataNumber(
        text,
        [
          /(?:fill_density|infill_sparse_density|infill_density)\s*[=:]\s*([\d.,]+)/i,
          /infill\s*[=:]\s*([\d.,]+)\s*%/i
        ]
      ),

    nozzleTemperature:
      metadataNumber(
        text,
        [
          /(?:nozzle_temperature|temperature)\s*[=:]\s*([\d.,]+)/i,
          /M104\s+S([\d.,]+)/i,
          /M109\s+S([\d.,]+)/i
        ]
      ),

    bedTemperature:
      metadataNumber(
        text,
        [
          /(?:bed_temperature|first_layer_bed_temperature)\s*[=:]\s*([\d.,]+)/i,
          /M140\s+S([\d.,]+)/i,
          /M190\s+S([\d.,]+)/i
        ]
      ),

    nozzleMm:
      metadataNumber(
        text,
        [
          /nozzle_diameter\s*[=:]\s*([\d.,]+)/i,
          /nozzle diameter\s*[=:]\s*([\d.,]+)/i
        ]
      ),

    material:
      metadataMaterial(
        text
      )
  })

const parseConfigNumber =
  (value, percent = false) => {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null
    }

    if (typeof value !== 'string') return null

    const normalized = value.trim().replace(',', '.')
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)%?$/.test(normalized)) return null
    if (!percent && normalized.endsWith('%')) return null

    const parsed = Number(normalized.replace(/%$/, ''))
    return Number.isFinite(parsed) ? parsed : null
  }

const uniformConfigValue =
  (config, key, parseValue, state, property) => {
    if (!Object.hasOwn(config, key)) return undefined

    const rawValues = Array.isArray(config[key]) ? config[key] : [config[key]]
    const values = rawValues.map(parseValue)
    if (
      !values.length ||
      values.some((value) => value === null) ||
      values.some((value) => Math.abs(value - values[0]) > 0.0001)
    ) {
      state.review = true
      if (property) state.variableFields.add(property)
      return undefined
    }

    return values[0]
  }

const profileFromOrcaProject =
  (config) => {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return { status: 'review_required', profile: {} }
    }

    const state = { review: false, variableFields: new Set() }
    const profile = {}
    const addNumber = (property, key, percent = false) => {
      const value = uniformConfigValue(config, key, (item) => parseConfigNumber(item, percent), state, property)
      if (value !== undefined) {
        if (property !== 'infillPercent' && value <= 0) {
          state.review = true
          state.variableFields.add(property)
        } else {
          profile[property] = value
        }
      }
    }

    addNumber('layerHeightMm', 'layer_height')
    addNumber('infillPercent', 'sparse_infill_density', true)
    addNumber('nozzleMm', 'nozzle_diameter')

    if (config.enable_support !== undefined) {
      const support = config.enable_support
      if (support === '0' || support === 0 || support === false) profile.support = false
      else if (support === '1' || support === 1 || support === true) profile.support = true
      else {
        state.review = true
        state.variableFields.add('support')
      }
    }

    const uniformPair = (firstKey, secondKey, property) => {
      const first = uniformConfigValue(config, firstKey, (item) => parseConfigNumber(item), state, property)
      const second = uniformConfigValue(config, secondKey, (item) => parseConfigNumber(item), state, property)
      if (first === undefined && second === undefined) return undefined
      if (
        first === undefined ||
        second === undefined ||
        first <= 0 ||
        second <= 0 ||
        Math.abs(first - second) > 0.0001
      ) {
        state.review = true
        state.variableFields.add(property)
        return undefined
      }
      return first
    }

    const nozzleTemperature = uniformPair('nozzle_temperature', 'nozzle_temperature_initial_layer', 'nozzleTemperature')
    if (nozzleTemperature !== undefined) profile.nozzleTemperature = nozzleTemperature

    const bedType = config.curr_bed_type || config.bed_type
    const bedTemperatureKeys = {
      'textured pei plate': 'textured_plate_temp',
      'cool plate': 'cool_plate_temp',
      'textured cool plate': 'textured_cool_plate_temp',
      'engineering plate': 'eng_plate_temp',
      'hot plate': 'hot_plate_temp',
      'supertack plate': 'supertack_plate_temp'
    }

    if (typeof bedType === 'string') {
      const bedKey = bedTemperatureKeys[bedType.trim().toLowerCase()]
      if (!bedKey) {
        state.review = true
        state.variableFields.add('bedTemperature')
      } else {
        const bedTemperature = uniformPair(bedKey, `${bedKey}_initial_layer`, 'bedTemperature')
        if (bedTemperature !== undefined) profile.bedTemperature = bedTemperature
      }
    }

    const infillValue = Object.hasOwn(config, 'sparse_infill_density')
      ? uniformConfigValue(config, 'sparse_infill_density', (item) => parseConfigNumber(item, true), state, 'infillPercent')
      : undefined
    if (infillValue !== undefined && (infillValue <= 0 || infillValue > 100)) {
      state.review = true
      state.variableFields.add('infillPercent')
      delete profile.infillPercent
    }

    return {
      status: state.review ? 'review_required' : Object.keys(profile).length ? 'partial' : 'missing',
      profile,
      variableFields: [...state.variableFields]
    }
  }

const orcaRecipeFields = [
  ['layerHeightMm', 'camada'],
  ['infillPercent', 'infill'],
  ['support', 'suporte'],
  ['nozzleTemperature', 'temperatura do bico'],
  ['bedTemperature', 'temperatura da mesa'],
  ['nozzleMm', 'diâmetro do bico']
]

const orcaProfileReport =
  (profile, variableFields = []) => {
    const variable = new Set(variableFields)
    return {
      found: orcaRecipeFields
        .filter(([key]) => Object.hasOwn(profile, key))
        .map(([key, label]) => ({ key, label, value: profile[key] })),
      missing: orcaRecipeFields
        .filter(([key]) => !Object.hasOwn(profile, key) && !variable.has(key))
        .map(([, label]) => label),
      variable: orcaRecipeFields
        .filter(([key]) => variable.has(key))
        .map(([, label]) => label)
    }
  }

const scopedOrcaFields =
  (entries) => {
    const fields = new Set()
    const mapConfigKey = (key) => {
      if (key === 'layer_height') fields.add('layerHeightMm')
      else if (key === 'sparse_infill_density') fields.add('infillPercent')
      else if (key === 'enable_support') fields.add('support')
      else if (key === 'nozzle_diameter') fields.add('nozzleMm')
      else if (key.startsWith('nozzle_temperature')) fields.add('nozzleTemperature')
      else if (key === 'bed_type' || /(?:plate_temp|_plate_temp)/.test(key)) fields.add('bedTemperature')
    }

    for (const entry of entries) {
      const name = entry.name.toLowerCase()
      if (/layer_heights_profile/.test(name)) fields.add('layerHeightMm')
      if (/custom_gcode_per_layer/.test(name)) {
        fields.add('nozzleTemperature')
        fields.add('bedTemperature')
      }
      if (/(?:print_setting_|(?:process|filament|machine)_settings_)/.test(name)) {
        return orcaRecipeFields.map(([key]) => key)
      }
      if (/model_settings\.config|layer_config_ranges\.xml/.test(name)) {
        const xml = entry.content.toString('utf8')
        const rootPattern = /model_settings\.config/.test(name)
          ? /<config\b[\s\S]*<\/config\s*>/i
          : /<objects\b[\s\S]*<\/objects\s*>/i
        const scopeTag = /model_settings\.config/.test(name) ? /<metadata\b/gi : /<option\b/gi
        const attributePattern = /\b(?:key|opt_key)\s*=\s*["']([^"']+)["']/gi
        const attributes = [...xml.matchAll(attributePattern)]
        const scopeTags = [...xml.matchAll(scopeTag)]
        if (!rootPattern.test(xml) || (scopeTags.length && scopeTags.length !== attributes.length)) {
          return orcaRecipeFields.map(([key]) => key)
        }
        for (const match of attributes) {
          mapConfigKey(match[1].toLowerCase())
        }
      }
    }

    return fields.size
      ? [...fields]
      : orcaRecipeFields.map(([key]) => key)
  }

const describeOrcaProfileReport =
  (report, reason = '') => {
    const formatValue = ({ key, label, value }) => {
      if (key === 'support') return `${label} (${value ? 'ativado' : 'desativado'})`
      if (key === 'layerHeightMm') return `${label} (${value} mm)`
      if (key === 'infillPercent') return `${label} (${value}%)`
      if (key === 'nozzleMm') return `${label} (${value} mm)`
      return `${label} (${value} °C)`
    }
    const parts = [
      `Encontrados: ${report.found.length ? report.found.map(formatValue).join(', ') : 'nenhum'}.`,
      `Ausentes: ${report.missing.length ? report.missing.join(', ') : 'nenhum'}.`
    ]
    if (report.variable.length) parts.push(`Variáveis/ambíguos: ${report.variable.join(', ')}.`)
    if (reason) parts.push(reason)
    return `3MF Orca — ${parts.join(' ')}`
  }

const mergeProfile =
  (...items) => {
    const merged = {}

    for (const item of items) {
      for (const [key, value] of Object.entries(item || {})) {
        if (
          value !== undefined &&
          value !== null &&
          value !== '' &&
          value !== 0
        ) {
          merged[key] = value
        }
      }
    }

    return merged
  }

const dimensionsFrom3mfModel =
  (xml) => {
    const unit =
      xml.match(
        /<model[^>]*\bunit=["']([^"']+)["']/i
      )?.[1]
        ?.toLowerCase() ||
      'millimeter'

    const factor =
      unitFactor[unit] ||
      1

    const bounds = {
      minX:
        Infinity,
      minY:
        Infinity,
      minZ:
        Infinity,
      maxX:
        -Infinity,
      maxY:
        -Infinity,
      maxZ:
        -Infinity
    }

    const vertexPattern =
      /<vertex\b[^>]*\bx=["']([^"']+)["'][^>]*\by=["']([^"']+)["'][^>]*\bz=["']([^"']+)["'][^>]*\/?>/gi

    let match = null
    let count = 0

    while ((match = vertexPattern.exec(xml))) {
      const x =
        number(match[1]) *
        factor
      const y =
        number(match[2]) *
        factor
      const z =
        number(match[3]) *
        factor

      bounds.minX =
        Math.min(bounds.minX, x)
      bounds.minY =
        Math.min(bounds.minY, y)
      bounds.minZ =
        Math.min(bounds.minZ, z)
      bounds.maxX =
        Math.max(bounds.maxX, x)
      bounds.maxY =
        Math.max(bounds.maxY, y)
      bounds.maxZ =
        Math.max(bounds.maxZ, z)
      count += 1
    }

    if (!count) return null

    return {
      x:
        bounds.maxX -
        bounds.minX,
      y:
        bounds.maxY -
        bounds.minY,
      z:
        bounds.maxZ -
        bounds.minZ
    }
  }

const dimensionsFromGcode =
  (text) => {
    const minMax =
      {
        minX:
          metadataNumber(text, [/MINX\s*:\s*([\d.,-]+)/i]),
        maxX:
          metadataNumber(text, [/MAXX\s*:\s*([\d.,-]+)/i]),
        minY:
          metadataNumber(text, [/MINY\s*:\s*([\d.,-]+)/i]),
        maxY:
          metadataNumber(text, [/MAXY\s*:\s*([\d.,-]+)/i]),
        minZ:
          metadataNumber(text, [/MINZ\s*:\s*([\d.,-]+)/i]),
        maxZ:
          metadataNumber(text, [/MAXZ\s*:\s*([\d.,-]+)/i])
      }

    if (
      minMax.maxX > minMax.minX &&
      minMax.maxY > minMax.minY &&
      minMax.maxZ > minMax.minZ
    ) {
      return {
        x:
          minMax.maxX -
          minMax.minX,
        y:
          minMax.maxY -
          minMax.minY,
        z:
          minMax.maxZ -
          minMax.minZ
      }
    }

    return null
  }

const decodeXmlAttribute =
  (value) => String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

const plateOptionsFromModelSettings =
  (xml) => {
    if (!/<config\b[\s\S]*<\/config\s*>/i.test(xml)) return []
    const plates = []
    const ids = new Set()
    for (const plate of xml.matchAll(/<plate\b[^>]*>([\s\S]*?)<\/plate\s*>/gi)) {
      const metadata = new Map()
      for (const item of plate[1].matchAll(/<metadata\b([^>]*)\/?>/gi)) {
        const attributes = new Map([...item[1].matchAll(/\b(key|value)\s*=\s*["']([^"']*)["']/gi)]
          .map(([, key, value]) => [key.toLowerCase(), decodeXmlAttribute(value)]))
        if (attributes.has('key') && attributes.has('value')) metadata.set(attributes.get('key'), attributes.get('value'))
      }
      const index = Number(metadata.get('plater_id'))
      if (!Number.isInteger(index) || index < 1 || ids.has(index)) return []
      ids.add(index)
      plates.push({ index, name: metadata.get('plater_name') || `Placa ${index}` })
    }
    return plates.sort((left, right) => left.index - right.index)
  }

export const extractPrintFileMetadata =
  async ({
    filePath,
    format
  }) => {
    const detectedFormat =
      String(format || '')
        .toLowerCase()

    if (detectedFormat === 'bgcode') {
      return {
        extracted:
          false,
        message:
          'BGCODE enviado. Metadados automaticos ainda nao foram extraidos para este formato.'
      }
    }

    if (detectedFormat === '3mf') {
      const buffer =
        await fs.readFile(
          filePath
        )

      const entries =
        zipEntries(
          buffer
        )

      const modelXml =
        entries
          .find((entry) => /3dmodel\.model$/i.test(entry.name))
          ?.content
          .toString('utf8') ||
        ''

      const text =
        entries
          .filter((entry) => /\.(model|config|xml|gcode|txt)$/i.test(entry.name))
          .map((entry) => entry.content.toString('utf8'))
          .join('\n')

      const projectSettingsEntries =
        entries.filter((entry) => /^Metadata\/project_settings\.config$/i.test(entry.name))

      const modelSettingsEntries =
        entries.filter((entry) => /^Metadata\/model_settings\.config$/i.test(entry.name))

      const plateOptions = modelSettingsEntries.length === 1
        ? plateOptionsFromModelSettings(modelSettingsEntries[0].content.toString('utf8'))
        : []

      const scopedSettings =
        entries.some((entry) =>
          /^Metadata\/(?:model_settings\.config|layer_config_ranges\.xml|custom_gcode_per_layer\.xml|layer_heights_profile[^/]*|print_setting_[^/]*|(?:process|filament|machine)_settings_[^/]*)$/i.test(entry.name)
        )

      const dimensions =
        compactDimensions(
          dimensionsFrom3mfModel(
            modelXml
          )
        )

      let profile = {}
      let profileStatus
      let message
      let profileReport

      if (projectSettingsEntries.length === 1) {
        try {
          const parsed =
            profileFromOrcaProject(
              JSON.parse(projectSettingsEntries[0].content.toString('utf8'))
            )

          profileStatus =
            scopedSettings
              ? 'review_required'
              : parsed.status
          const variableFields = [...new Set([
            ...parsed.variableFields,
            ...(scopedSettings ? scopedOrcaFields(entries) : [])
          ])]
          profile = Object.fromEntries(
            Object.entries(parsed.profile)
              .filter(([key]) => !variableFields.includes(key))
          )
          profileReport = orcaProfileReport(profile, variableFields)
          message = describeOrcaProfileReport(
            profileReport,
            scopedSettings
              ? 'O projeto também contém ajustes por objeto, placa ou camada; confirme a receita efetiva no slicer antes de validar.'
              : profileStatus === 'review_required'
                ? 'Há valores inválidos ou múltiplos valores possíveis; decida a receita no slicer antes de validar.'
                : 'Confira a receita importada antes de validar.'
          )
        } catch {
          profileStatus = 'review_required'
          profileReport = orcaProfileReport({}, orcaRecipeFields.map(([key]) => key))
          message = describeOrcaProfileReport(profileReport, 'A configuração JSON do projeto é inválida; revise o arquivo no slicer.')
        }
      } else if (projectSettingsEntries.length > 1) {
        profileStatus = 'review_required'
        profileReport = orcaProfileReport({}, orcaRecipeFields.map(([key]) => key))
        message = describeOrcaProfileReport(profileReport, 'O 3MF contém mais de uma configuração global; revise o arquivo no slicer.')
      } else if (scopedSettings) {
        profileStatus = 'review_required'
        profileReport = orcaProfileReport({}, orcaRecipeFields.map(([key]) => key))
        message = describeOrcaProfileReport(profileReport, 'O 3MF contém ajustes por objeto, placa ou camada; revise o projeto no slicer.')
      } else {
        profile = profileFromText(text)
        message =
          dimensions
            ? 'Metadados extraidos do arquivo 3MF. Confira antes de validar a receita.'
            : 'Arquivo 3MF enviado. Confira dimensoes, material e perfil antes de validar.'
      }

      return {
        extracted:
          Boolean(
            dimensions ||
              text
          ),
        dimensions,
        profile,
        profileStatus,
        profileReport,
        plateOptions,
        message
      }
    }

    if (detectedFormat === 'gcode') {
      const text =
        await fs.readFile(
          filePath,
          'utf8'
        )

      const dimensions =
        compactDimensions(
          dimensionsFromGcode(
            text
          )
        )

      return {
        extracted:
          true,
        dimensions,
        profile:
          profileFromText(
            text
          ),
        message:
          'Metadados extraidos do G-code. Confira antes de validar a receita.'
      }
    }

    return {
      extracted:
        false,
      message:
        'Formato sem extracao automatica de metadados.'
    }
  }

export const applyPrintFileMetadataToProduct =
  (product, metadata) => {
    const profile =
      metadata?.profile ||
      {}

    const isOrcaProject =
      ['partial', 'missing', 'review_required'].includes(metadata?.profileStatus)
    const recipeKeys = new Set(orcaRecipeFields.map(([key]) => key))
    const nextPrintProfile = {
      ...Object.fromEntries(
        Object.entries(product.printProfile || {})
          .filter(([key]) => !isOrcaProject || !recipeKeys.has(key))
      )
    }

    const hasProfileValue =
      (value) => metadata?.profileStatus === 'partial'
        ? value !== undefined
        : Boolean(value)

    if (hasProfileValue(profile.layerHeightMm)) {
      nextPrintProfile.layerHeightMm =
        profile.layerHeightMm
    }

    if (hasProfileValue(profile.infillPercent)) {
      nextPrintProfile.infillPercent =
        profile.infillPercent
    }

    if (hasProfileValue(profile.nozzleTemperature)) {
      nextPrintProfile.nozzleTemperature =
        profile.nozzleTemperature
    }

    if (hasProfileValue(profile.bedTemperature)) {
      nextPrintProfile.bedTemperature =
        profile.bedTemperature
    }

    if (profile.support !== undefined) {
      nextPrintProfile.support =
        profile.support
    }

    const nextCompatibility = {
      ...(product.compatibility || {})
    }
    if (isOrcaProject) delete nextCompatibility.nozzleMm

    if (hasProfileValue(profile.nozzleMm)) {
      nextCompatibility.nozzleMm =
        profile.nozzleMm
    }

    if (hasProfileValue(profile.material)) {
      nextCompatibility.materials =
        [profile.material]
    }

    const extracted = {}
    if (metadata?.dimensions) extracted.dimensions = metadata.dimensions
    for (const key of ['layerHeightMm', 'infillPercent', 'nozzleTemperature', 'bedTemperature']) {
      if (hasProfileValue(profile[key])) extracted[key] = profile[key]
    }
    if (typeof profile.support === 'boolean') extracted.support = profile.support
    if (hasProfileValue(profile.nozzleMm)) extracted.nozzleMm = profile.nozzleMm
    if (hasProfileValue(profile.material)) extracted.materials = [profile.material]

    const priorOrigin = product.printProfile?.recipeOrigin || {}
    const plateOptions = Array.isArray(metadata?.plateOptions)
      ? metadata.plateOptions.filter((plate) => Number.isInteger(Number(plate?.index)) && Number(plate.index) > 0)
        .map((plate) => ({ index: Number(plate.index), name: String(plate.name || `Placa ${plate.index}`).slice(0, 80) }))
      : []
    const currentFileHash = String(product.printFileHash || '')
    const previousPlateIndex = Number(product.printProfile?.plateIndex)
    const previousInventoryHash = String(product.printProfile?.plateInventoryHash || '')
    const previousPlateOptions = Array.isArray(product.printProfile?.plateOptions) ? product.printProfile.plateOptions : []
    const selectedPlateExists = plateOptions.some((plate) => plate.index === previousPlateIndex)
    const canKeepPlateSelection = currentFileHash && Number.isSafeInteger(previousPlateIndex) && previousPlateIndex > 0 && (
      (previousInventoryHash === currentFileHash && (!plateOptions.length || selectedPlateExists)) ||
      (!previousInventoryHash && previousPlateOptions.length === 0 && (!plateOptions.length || selectedPlateExists))
    )
    if (plateOptions.length) {
      nextPrintProfile.plateOptions = plateOptions
      nextPrintProfile.plateInventoryHash = currentFileHash
    } else {
      delete nextPrintProfile.plateOptions
      if (canKeepPlateSelection) nextPrintProfile.plateInventoryHash = currentFileHash
      else delete nextPrintProfile.plateInventoryHash
    }
    if (!canKeepPlateSelection) delete nextPrintProfile.plateIndex
    const manualFields = new Set(Array.isArray(priorOrigin.manualFields) ? priorOrigin.manualFields : [])
    for (const key of Object.keys(extracted)) manualFields.delete(key)
    if (isOrcaProject) {
      for (const [key] of orcaRecipeFields) {
        if (!Object.hasOwn(extracted, key)) manualFields.delete(key)
      }
    }
    const recipeOrigin = {
      fileHash: product.printFileHash || '',
      format: String(product.printFileFormat || '').toLowerCase(),
      extracted,
      manualFields: [...manualFields]
    }
    nextPrintProfile.recipeOrigin = recipeOrigin

    return {
      ...product,
      dimensions:
        metadata?.dimensions ||
        product.dimensions ||
        '',
      layer: isOrcaProject
        ? (hasProfileValue(profile.layerHeightMm) ? profile.layerHeightMm : undefined)
        : (hasProfileValue(profile.layerHeightMm) ? profile.layerHeightMm : undefined) ?? product.layer,
      infill: isOrcaProject
        ? (hasProfileValue(profile.infillPercent) ? profile.infillPercent : undefined)
        : (hasProfileValue(profile.infillPercent) ? profile.infillPercent : undefined) ?? product.infill,
      printProfile:
        mergeProfile(
          nextPrintProfile
        ),
      compatibility:
        mergeProfile(
          nextCompatibility
        ),
      validationMessage:
        metadata?.message ||
        product.validationMessage ||
        ''
    }
  }

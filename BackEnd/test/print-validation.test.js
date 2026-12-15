import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createPrintCompatibilityTarget,
  validatePrintCompatibility
} from '../src/services/printValidation.js'

test('receita validada permite impressao compativel', () => {
  const result =
    validatePrintCompatibility({
      product: {
        dimensions:
          '120 x 80 x 45',
        print_file_name:
          'suporte.3mf',
        print_file_format:
          '3mf',
        print_file_hash:
          'sha256-mock',
        print_file_storage_key:
          'tenant/product/sha256-mock.3mf',
        validation_status:
          'validated',
        compatibility: {
          materials:
            ['PLA'],
          nozzleMm:
            0.4
        },
        print_profile: {
          layerHeightMm:
            0.2,
          infillPercent:
            15
        }
      },
      printer: {
        volume:
          '256 x 256 x 256',
        agent_protocol:
          'bambu'
      },
      filament: {
        material:
          'PLA'
      }
    })

  assert.equal(
    result.valid,
    true
  )

  assert.deepEqual(
    result.errors,
    []
  )
})

test('preparar G-code valida o formato de saida sem trocar o arquivo fonte 3MF', () => {
  const source = {
    dimensions: '100 x 100 x 100',
    print_file_name: 'peca.3mf',
    print_file_format: '3mf',
    slicing_artifact_name: 'peca.gcode',
    slicing_artifact_format: 'gcode',
    slicing_artifact_sha256: 'sha256-gcode',
    slicing_artifact_size_bytes: 128,
    slicing_artifact_storage_key: 'tenant/job/peca.gcode',
    print_file_hash: 'sha256-mock',
    print_file_storage_key: 'tenant/product/peca.3mf',
    validation_status: 'validated',
    compatibility: { materials: ['PLA'], nozzleMm: 0.4 },
    print_profile: { layerHeightMm: 0.2, infillPercent: 15 }
  }
  const target = createPrintCompatibilityTarget(source, 'slice')
  const startTarget = createPrintCompatibilityTarget(source, 'start')
  const unpreparedStartTarget = createPrintCompatibilityTarget({ ...source, slicing_artifact_storage_key: null }, 'start')
  const startResult = validatePrintCompatibility({
    product: startTarget,
    printer: { volume: '220 x 220 x 250', min_layer_height: 0.05, max_layer_height: 0.3, nozzle_mm: 0.4, agent_protocol: 'octoprint' },
    filament: { material: 'PLA' },
    job: { quantity: 1 }
  })
  const result = validatePrintCompatibility({
    product: target,
    printer: { volume: '220 x 220 x 250', min_layer_height: 0.05, max_layer_height: 0.3, nozzle_mm: 0.4, agent_protocol: 'octoprint' },
    filament: { material: 'PLA' },
    job: { quantity: 1 }
  })

  assert.equal(source.print_file_format, '3mf')
  assert.equal(source.print_file_name, 'peca.3mf')
  assert.equal(target.print_file_format, 'gcode')
  assert.equal(target.print_file_name, 'peca.gcode')
  assert.notEqual(startTarget, source)
  assert.equal(startTarget.print_file_name, 'peca.gcode')
  assert.equal(startTarget.print_file_format, 'gcode')
  assert.equal(startTarget.print_file_hash, 'sha256-gcode')
  assert.equal(startTarget.print_file_storage_key, 'tenant/job/peca.gcode')
  assert.equal(startTarget.print_file_size_bytes, 128)
  assert.equal(unpreparedStartTarget.print_file_name, 'peca.3mf')
  assert.equal(unpreparedStartTarget.print_file_format, '3mf')
  assert.equal(startResult.valid, true, startResult.errors.join('; '))
  assert.equal(result.valid, true, result.errors.join('; '))
})

test('artefato G-code em contenedor 3MF e reconhecido como G-code', () => {
  const result = validatePrintCompatibility({
    product: {
      dimensions: '100 x 100 x 100',
      print_file_name: 'peca.gcode.3mf',
      print_file_format: 'gcode',
      print_file_hash: 'sha256-mock',
      print_file_storage_key: 'tenant/product/peca.gcode.3mf',
      validation_status: 'validated',
      compatibility: { materials: ['PLA'], nozzleMm: 0.4 },
      print_profile: { layerHeightMm: 0.2, infillPercent: 15 }
    },
    printer: { volume: '256 x 256 x 256', min_layer_height: 0.05, max_layer_height: 0.3, nozzle_mm: 0.4, agent_protocol: 'bambu' },
    filament: { material: 'PLA' },
    job: { quantity: 1 }
  })

  assert.equal(result.valid, true, result.errors.join('; '))
})

test('arquivo legado gcode.3mf declarado como 3MF mantem o formato compatível', () => {
  const result = validatePrintCompatibility({
    product: {
      dimensions: '100 x 100 x 100',
      print_file_name: 'peca.gcode.3mf',
      print_file_format: '3mf',
      print_file_hash: 'sha256-mock',
      print_file_storage_key: 'tenant/product/peca.gcode.3mf',
      validation_status: 'validated',
      compatibility: { materials: ['PLA'], nozzleMm: 0.4 },
      print_profile: { layerHeightMm: 0.2, infillPercent: 15 }
    },
    printer: { volume: '256 x 256 x 256', min_layer_height: 0.05, max_layer_height: 0.3, nozzle_mm: 0.4, agent_protocol: 'bambu' },
    filament: { material: 'PLA' },
    job: { quantity: 1 }
  })

  assert.equal(result.valid, true, result.errors.join('; '))
})

test('contenedor gcode.3mf nao e aceito como G-code textual em outros protocolos', () => {
  for (const protocol of ['marlin', 'octoprint', 'moonraker', 'prusalink']) {
    const result = validatePrintCompatibility({
      product: {
        dimensions: '100 x 100 x 100',
        print_file_name: 'peca.gcode.3mf',
        print_file_format: 'gcode',
        print_file_hash: 'sha256-mock',
        print_file_storage_key: 'tenant/product/peca.gcode.3mf',
        validation_status: 'validated',
        compatibility: { materials: ['PLA'], nozzleMm: 0.4 },
        print_profile: { layerHeightMm: 0.2, infillPercent: 15 }
      },
      printer: { volume: '256 x 256 x 256', min_layer_height: 0.05, max_layer_height: 0.3, nozzle_mm: 0.4, agent_protocol: protocol },
      filament: { material: 'PLA' },
      job: { quantity: 1 }
    })

    assert.equal(result.valid, false, `${protocol} nao deve tratar contenedor 3MF como G-code textual`)
  }
})

test('receita aceita materiais separados por virgula', () => {
  const result =
    validatePrintCompatibility({
      product: {
        dimensions:
          '120 x 80 x 45',
        print_file_name:
          'suporte.gcode',
        print_file_format:
          'gcode',
        print_file_hash:
          'sha256-mock',
        print_file_storage_key:
          'tenant/product/sha256-mock.gcode',
        validation_status:
          'validated',
        compatibility: {
          materials:
            'PLA, PETG',
          nozzleMm:
            0.4
        },
        print_profile: {
          layerHeightMm:
            0.2,
          infillPercent:
            15
        }
      },
      printer: {
        volume:
          '220 x 220 x 250',
        agent_protocol:
          'marlin'
      },
      filament: {
        material:
          'PETG'
      },
      job: {
        quantity:
          1
      }
    })

  assert.equal(
    result.valid,
    true
  )
})

test('receita invalida bloqueia formato, volume, material e status', () => {
  const result =
    validatePrintCompatibility({
      product: {
        dimensions:
          '300 x 80 x 45',
        print_file_name:
          'suporte.3mf',
        print_file_format:
          '3mf',
        validation_status:
          'needs_validation',
        compatibility: {
          materials:
            ['PETG']
        }
      },
      printer: {
        volume:
          '220 x 220 x 250',
        agent_protocol:
          'marlin'
      },
      filament: {
        material:
          'PLA'
      }
    })

  assert.equal(
    result.valid,
    false
  )

  assert.ok(
    result.errors.some((error) => error.includes('Formato'))
  )

  assert.ok(
    result.errors.some((error) => error.includes('excede o volume'))
  )

  assert.ok(
    result.errors.some((error) => error.includes('Material'))
  )

  assert.ok(
    result.errors.some((error) => error.includes('Receita'))
  )
})

test('receita invalida bloqueia extensao divergente e quantidade invalida', () => {
  const result =
    validatePrintCompatibility({
      product: {
        dimensions:
          '120 x 80 x 45',
        print_file_name:
          'suporte.stl',
        print_file_format:
          'gcode',
        print_file_hash:
          'sha256-mock',
        print_file_storage_key:
          'tenant/product/sha256-mock.gcode',
        validation_status:
          'validated',
        compatibility: {
          materials:
            ['PLA'],
          nozzleMm:
            0.4
        },
        print_profile: {
          layerHeightMm:
            0.2,
          infillPercent:
            15
        }
      },
      printer: {
        volume:
          '220 x 220 x 250',
        agent_protocol:
          'marlin'
      },
      filament: {
        material:
          'PLA'
      },
      job: {
        quantity:
          0
      }
    })

  assert.equal(
    result.valid,
    false
  )

  assert.ok(
    result.errors.some((error) => error.includes('Extensao'))
  )

  assert.ok(
    result.errors.some((error) => error.includes('Quantidade'))
  )
})

test('receita invalida bloqueia bico incompativel com impressora', () => {
  const result =
    validatePrintCompatibility({
      product: {
        dimensions:
          '120 x 80 x 45',
        print_file_name:
          'suporte.gcode',
        print_file_format:
          'gcode',
        print_file_hash:
          'sha256-mock',
        print_file_storage_key:
          'tenant/product/sha256-mock.gcode',
        validation_status:
          'validated',
        compatibility: {
          materials:
            ['PLA'],
          nozzleMm:
            0.6
        },
        print_profile: {
          layerHeightMm:
            0.2,
          infillPercent:
            15
        }
      },
      printer: {
        volume:
          '220 x 220 x 250',
        agent_protocol:
          'marlin',
        nozzle_mm:
          0.4
      },
      filament: {
        material:
          'PLA'
      }
    })

  assert.equal(
    result.valid,
    false
  )

  assert.ok(
    result.errors.some((error) => error.includes('bico'))
  )
})

test('receita invalida bloqueia camada e preenchimento fora do perfil', () => {
  const result =
    validatePrintCompatibility({
      product: {
        dimensions:
          '120 x 80 x 45',
        print_file_name:
          'suporte.gcode',
        print_file_format:
          'gcode',
        print_file_hash:
          'sha256-mock',
        print_file_storage_key:
          'tenant/product/sha256-mock.gcode',
        validation_status:
          'validated',
        compatibility: {
          materials:
            ['PLA'],
          nozzleMm:
            0.4
        },
        print_profile: {
          layerHeightMm:
            0.35,
          infillPercent:
            125
        }
      },
      printer: {
        volume:
          '220 x 220 x 250',
        agent_protocol:
          'marlin',
        nozzle_mm:
          0.4,
        min_layer_height:
          0.08,
        max_layer_height:
          0.28
      },
      filament: {
        material:
          'PLA'
      }
    })

  assert.equal(
    result.valid,
    false
  )

  assert.ok(
    result.errors.some((error) => error.includes('camada'))
  )

  assert.ok(
    result.errors.some((error) => error.includes('Preenchimento'))
  )
})

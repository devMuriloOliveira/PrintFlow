import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  applyPrintFileMetadataToProduct,
  extractPrintFileMetadata
} from '../src/services/printFileMetadata.js'

const writeTempFile =
  async (
    name,
    content
  ) => {
    const folder =
      await fs.mkdtemp(
        path.join(
          os.tmpdir(),
          'printflow-metadata-'
        )
      )

    const filePath =
      path.join(
        folder,
        name
      )

    await fs.writeFile(
      filePath,
      content
    )

    return filePath
  }

const makeStoredZip =
  (entries) => {
    const localParts = []
    const centralParts = []
    let offset = 0

    for (const entry of entries) {
      const name =
        Buffer.from(
          entry.name,
          'utf8'
        )

      const content =
        Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(
              entry.content,
              'utf8'
            )

      const local =
        Buffer.alloc(
          30
        )

      local.writeUInt32LE(
        0x04034b50,
        0
      )
      local.writeUInt16LE(
        20,
        4
      )
      local.writeUInt16LE(
        0,
        8
      )
      local.writeUInt32LE(
        content.length,
        18
      )
      local.writeUInt32LE(
        content.length,
        22
      )
      local.writeUInt16LE(
        name.length,
        26
      )

      localParts.push(
        local,
        name,
        content
      )

      const central =
        Buffer.alloc(
          46
        )

      central.writeUInt32LE(
        0x02014b50,
        0
      )
      central.writeUInt16LE(
        20,
        4
      )
      central.writeUInt16LE(
        20,
        6
      )
      central.writeUInt16LE(
        0,
        10
      )
      central.writeUInt32LE(
        content.length,
        20
      )
      central.writeUInt32LE(
        content.length,
        24
      )
      central.writeUInt16LE(
        name.length,
        28
      )
      central.writeUInt32LE(
        offset,
        42
      )

      centralParts.push(
        central,
        name
      )

      offset +=
        local.length +
        name.length +
        content.length
    }

    const centralDirectory =
      Buffer.concat(
        centralParts
      )

    const eocd =
      Buffer.alloc(
        22
      )

    eocd.writeUInt32LE(
      0x06054b50,
      0
    )
    eocd.writeUInt16LE(
      entries.length,
      8
    )
    eocd.writeUInt16LE(
      entries.length,
      10
    )
    eocd.writeUInt32LE(
      centralDirectory.length,
      12
    )
    eocd.writeUInt32LE(
      offset,
      16
    )

    return Buffer.concat([
      ...localParts,
      centralDirectory,
      eocd
    ])
  }

test('extrai dimensoes e perfil basico de G-code', async () => {
  const filePath =
    await writeTempFile(
      'part.gcode',
      [
        ';MINX:10',
        ';MAXX:130',
        ';MINY:5',
        ';MAXY:85',
        ';MINZ:0.2',
        ';MAXZ:45.2',
        '; layer_height = 0.2',
        '; fill_density = 15%',
        '; nozzle_diameter = 0.4',
        '; filament_type = PLA',
        'M104 S205',
        'M140 S60'
      ].join('\n')
    )

  const metadata =
    await extractPrintFileMetadata({
      filePath,
      format:
        'gcode'
    })

  assert.equal(
    metadata.dimensions,
    '120 x 80 x 45'
  )

  assert.equal(
    metadata.profile.layerHeightMm,
    0.2
  )

  assert.equal(
    metadata.profile.infillPercent,
    15
  )

  assert.equal(
    metadata.profile.material,
    'PLA'
  )
})

test('mantem campos legados existentes quando o G-code não contém esses metadados', async () => {
  const filePath =
    await writeTempFile(
      'partial.gcode',
      '; layer_height = 0.16'
    )

  const metadata =
    await extractPrintFileMetadata({
      filePath,
      format: 'gcode'
    })

  const product =
    applyPrintFileMetadataToProduct(
      {
        layer: 0.2,
        infill: 20,
        printProfile: {
          infillPercent: 20,
          nozzleTemperature: 210
        }
      },
      metadata
    )

  assert.equal(product.layer, 0.16)
  assert.equal(product.infill, 20)
  assert.equal(product.printProfile.infillPercent, 20)
  assert.equal(product.printProfile.nozzleTemperature, 210)
})

test('extrai dimensoes de modelo 3MF', async () => {
  const filePath =
    await writeTempFile(
      'part.3mf',
      makeStoredZip([
        {
          name:
            '3D/3dmodel.model',
          content:
            `<?xml version="1.0" encoding="UTF-8"?>
            <model unit="millimeter">
              <resources>
                <object id="1" type="model">
                  <mesh>
                    <vertices>
                      <vertex x="0" y="0" z="0" />
                      <vertex x="120" y="80" z="45" />
                    </vertices>
                  </mesh>
                </object>
              </resources>
            </model>`
        },
        {
          name:
            'Metadata/print.config',
          content:
            'layer_height = 0.16\nnozzle_diameter = 0.4\nfilament_type = PETG'
        }
      ])
    )

  const metadata =
    await extractPrintFileMetadata({
      filePath,
      format:
        '3mf'
    })

  assert.equal(
    metadata.dimensions,
    '120 x 80 x 45'
  )

  const product =
    applyPrintFileMetadataToProduct(
      {
        name:
          'Produto'
      },
      metadata
    )

  assert.equal(
    product.dimensions,
    '120 x 80 x 45'
  )

  assert.equal(
    product.printProfile.layerHeightMm,
    0.16
  )

  assert.deepEqual(
    product.compatibility.materials,
    ['PETG']
  )
})

test('importa receita global Orca v2.4.2 sem transformar material em filamento de estoque', async () => {
  const filePath =
    await writeTempFile(
      'orca-project.3mf',
      makeStoredZip([
        {
          name:
            'Metadata/project_settings.config',
          content:
            JSON.stringify({
              layer_height: '0.2',
              sparse_infill_density: '15%',
              enable_support: '0',
              nozzle_temperature: ['205'],
              nozzle_temperature_initial_layer: ['205'],
              curr_bed_type: 'Textured PEI Plate',
              textured_plate_temp: ['60'],
              textured_plate_temp_initial_layer: ['60'],
              nozzle_diameter: ['0.4'],
              filament_type: ['PLA Basic']
            })
        }
      ])
    )

  const metadata =
    await extractPrintFileMetadata({
      filePath,
      format: '3mf'
    })

  assert.equal(metadata.profileStatus, 'partial')
  assert.equal(metadata.profile.layerHeightMm, 0.2)
  assert.equal(metadata.profile.infillPercent, 15)
  assert.equal(metadata.profile.support, false)
  assert.equal(metadata.profile.nozzleTemperature, 205)
  assert.equal(metadata.profile.bedTemperature, 60)
  assert.equal(metadata.profile.nozzleMm, 0.4)
  assert.equal(metadata.profile.material, undefined)

  const product =
    applyPrintFileMetadataToProduct(
      { name: 'Produto', compatibility: { materials: ['PETG', 'PLA'] } },
      metadata
    )

  assert.equal(product.printProfile.support, false)
  assert.deepEqual(product.compatibility.materials, ['PETG', 'PLA'])
})

test('extrai inventario de placas do 3MF Orca e substituicao de arquivo invalida a selecao antiga', async () => {
  const filePath = await writeTempFile('orca-multiplate-project.3mf', makeStoredZip([
    {
      name: 'Metadata/model_settings.config',
      content: '<config><plate><metadata key="plater_id" value="1"/><metadata key="plater_name" value="Corpo"/></plate><plate><metadata key="plater_id" value="2"/><metadata key="plater_name" value="Tampa &amp; suporte"/></plate></config>'
    },
    { name: 'Metadata/project_settings.config', content: JSON.stringify({ layer_height: '0.2' }) }
  ]))

  const metadata = await extractPrintFileMetadata({ filePath, format: '3mf' })
  assert.deepEqual(metadata.plateOptions, [
    { index: 1, name: 'Corpo' },
    { index: 2, name: 'Tampa & suporte' }
  ])

  const product = applyPrintFileMetadataToProduct({
    printFileHash: 'new-file-hash',
    printProfile: {
      plateIndex: 7,
      plateInventoryHash: 'old-file-hash',
      recipeOrigin: { fileHash: 'old-file-hash' }
    }
  }, metadata)

  assert.deepEqual(product.printProfile.plateOptions, metadata.plateOptions)
  assert.equal(product.printProfile.plateInventoryHash, 'new-file-hash')
  assert.equal(product.printProfile.plateIndex, undefined)
})

test('preserva selecao manual feita para o arquivo novo durante a extracao', () => {
  const product = applyPrintFileMetadataToProduct({
    printFileHash: 'new-file-hash',
    printFileFormat: '3mf',
    printProfile: { plateIndex: 2, plateInventoryHash: '' }
  }, {
    plateOptions: [{ index: 1, name: 'Corpo' }, { index: 2, name: 'Tampa' }],
    profile: {},
    message: 'Placas extraidas.'
  })

  assert.equal(product.printProfile.plateIndex, 2)
  assert.equal(product.printProfile.plateInventoryHash, 'new-file-hash')
})

test('preserva selecao manual vinculada ao mesmo 3MF quando o inventario nao foi extraido', () => {
  const metadata = { profile: {}, message: 'Inventario de placas indisponivel.' }
  const uploaded = applyPrintFileMetadataToProduct({
    printFileHash: 'same-file-hash',
    printFileFormat: '3mf',
    printProfile: { plateIndex: 2, plateInventoryHash: '' }
  }, metadata)

  assert.equal(uploaded.printProfile.plateIndex, 2)
  assert.equal(uploaded.printProfile.plateInventoryHash, 'same-file-hash')

  const reprocessed = applyPrintFileMetadataToProduct(uploaded, metadata)
  assert.equal(reprocessed.printProfile.plateIndex, 2)
  assert.equal(reprocessed.printProfile.plateInventoryHash, 'same-file-hash')
})

test('limpa valores antigos ausentes no novo 3MF e informa campos encontrados e ausentes', async () => {
  const filePath = await writeTempFile('orca-partial-project.3mf', makeStoredZip([
    {
      name: 'Metadata/project_settings.config',
      content: JSON.stringify({ layer_height: '0.2', enable_support: '0' })
    }
  ]))

  const metadata = await extractPrintFileMetadata({ filePath, format: '3mf' })
  const product = applyPrintFileMetadataToProduct({
    layer: 0.16,
    infill: 20,
    printProfile: {
      layerHeightMm: 0.16,
      infillPercent: 20,
      support: true,
      nozzleTemperature: 210,
      bedTemperature: 60
    },
    compatibility: { nozzleMm: 0.6, materials: ['PETG'] }
  }, metadata)

  assert.equal(product.layer, 0.2)
  assert.equal(product.infill, undefined)
  assert.deepEqual(product.printProfile, {
    layerHeightMm: 0.2,
    support: false,
    recipeOrigin: {
      fileHash: '',
      format: '',
      extracted: { layerHeightMm: 0.2, support: false },
      manualFields: []
    }
  })
  assert.deepEqual(product.compatibility, { materials: ['PETG'] })
  assert.match(product.validationMessage, /encontrados.*camada.*suporte/i)
  assert.match(product.validationMessage, /ausentes.*infill.*temperatura/i)
})

test('registra hash e somente os valores realmente extraídos do novo 3MF', () => {
  const product = applyPrintFileMetadataToProduct({
    printFileHash: 'hash-new-file',
    printFileFormat: '3mf',
    printProfile: {
      layerHeightMm: 0.16,
      infillPercent: 20,
      support: true,
      recipeOrigin: {
        fileHash: '',
        format: '',
        extracted: {},
        manualFields: ['layerHeightMm', 'infillPercent', 'support']
      }
    }
  }, {
    dimensions: '100 x 80 x 20',
    profile: { layerHeightMm: 0.2, support: false },
    profileStatus: 'partial',
    message: 'Encontrados: camada, suporte.'
  })

  assert.deepEqual(product.printProfile.recipeOrigin, {
    fileHash: 'hash-new-file',
    format: '3mf',
    extracted: { dimensions: '100 x 80 x 20', layerHeightMm: 0.2, support: false },
    manualFields: []
  })
})

test('mantém campos manuais ausentes de uma extração textual parcial', () => {
  const product = applyPrintFileMetadataToProduct({
    printFileHash: 'gcode-hash',
    printFileFormat: 'gcode',
    printProfile: {
      infillPercent: 30,
      recipeOrigin: {
        fileHash: '',
        format: '',
        extracted: {},
        manualFields: ['infillPercent']
      }
    }
  }, {
    dimensions: '40 x 40 x 10',
    profile: { layerHeightMm: 0.24 },
    message: 'Metadados extraídos do G-code.'
  })

  assert.deepEqual(product.printProfile.recipeOrigin, {
    fileHash: 'gcode-hash',
    format: 'gcode',
    extracted: { dimensions: '40 x 40 x 10', layerHeightMm: 0.24 },
    manualFields: ['infillPercent']
  })
})

test('não registra sentinelas zero como valores extraídos do G-code', async () => {
  const filePath = await writeTempFile(
    'partial-recipe.gcode',
    '; layer_height = 0.24\nG1 X10 Y10\n'
  )
  const metadata = await extractPrintFileMetadata({ filePath, format: 'gcode' })
  const product = applyPrintFileMetadataToProduct({
    printFileHash: 'partial-gcode-hash',
    printFileFormat: 'gcode',
    printProfile: {
      infillPercent: 30,
      nozzleTemperature: 215,
      recipeOrigin: {
        manualFields: ['infillPercent', 'nozzleTemperature']
      }
    }
  }, metadata)

  assert.equal(metadata.profile.layerHeightMm, 0.24)
  assert.equal(metadata.profile.infillPercent, 0)
  assert.equal(metadata.profile.nozzleTemperature, 0)
  assert.deepEqual(product.printProfile.recipeOrigin, {
    fileHash: 'partial-gcode-hash',
    format: 'gcode',
    extracted: { layerHeightMm: 0.24 },
    manualFields: ['infillPercent', 'nozzleTemperature']
  })
  assert.equal(product.printProfile.infillPercent, 30)
  assert.equal(product.printProfile.nozzleTemperature, 215)
})

test('preserva valores globais legíveis e marca explicitamente a temperatura variável', async () => {
  const filePath = await writeTempFile('orca-variable-temperature.3mf', makeStoredZip([
    {
      name: 'Metadata/project_settings.config',
      content: JSON.stringify({
        layer_height: '0.2',
        nozzle_temperature: ['205', '220'],
        nozzle_temperature_initial_layer: ['205', '220']
      })
    }
  ]))

  const metadata = await extractPrintFileMetadata({ filePath, format: '3mf' })
  const product = applyPrintFileMetadataToProduct({
    printProfile: { layerHeightMm: 0.16, nozzleTemperature: 210 }
  }, metadata)

  assert.equal(product.printProfile.layerHeightMm, 0.2)
  assert.equal(product.printProfile.nozzleTemperature, undefined)
  assert.match(product.validationMessage, /variáveis\/ambíguos.*temperatura do bico/i)
})

test('separa override por objeto da receita global e não conserva a camada antiga', async () => {
  const filePath = await writeTempFile('orca-object-layer-override.3mf', makeStoredZip([
    {
      name: 'Metadata/project_settings.config',
      content: JSON.stringify({ layer_height: '0.2', sparse_infill_density: '15%' })
    },
    {
      name: 'Metadata/model_settings.config',
      content: '<config><object id="1"><metadata key="layer_height" value="0.16"/></object></config>'
    }
  ]))

  const metadata = await extractPrintFileMetadata({ filePath, format: '3mf' })
  const product = applyPrintFileMetadataToProduct({
    layer: 0.24,
    infill: 20,
    printProfile: { layerHeightMm: 0.24, infillPercent: 20, nozzleTemperature: 210 }
  }, metadata)

  assert.deepEqual(metadata.profileReport.found.map(({ key }) => key), ['infillPercent'])
  assert.deepEqual(metadata.profileReport.variable, ['camada'])
  assert.equal(product.layer, undefined)
  assert.equal(product.printProfile.layerHeightMm, undefined)
  assert.equal(product.infill, 15)
  assert.equal(product.printProfile.infillPercent, 15)
  assert.equal(product.printProfile.nozzleTemperature, undefined)
  assert.match(product.validationMessage, /Variáveis\/ambíguos: camada/i)
})

test('marca campos variáveis e descarta valores antigos quando o projeto exige revisão', async () => {
  for (const entries of [
    [
      {
        name: 'Metadata/project_settings.config',
        content: JSON.stringify({
          layer_height: '0.2',
          sparse_infill_density: '15%',
          nozzle_temperature: ['205', '220'],
          nozzle_temperature_initial_layer: ['205', '220']
        })
      }
    ],
    [
      {
        name: 'Metadata/project_settings.config',
        content: JSON.stringify({ layer_height: '0.2', sparse_infill_density: '15%' })
      },
      {
        name: 'Metadata/model_settings.config',
        content: '<config><object id="1"><metadata key="layer_height" value="0.16"/></object></config>'
      }
    ],
    [
      {
        name: 'Metadata/project_settings.config',
        content: JSON.stringify({
          layer_height: '0.2',
          sparse_infill_density: '15%',
          nozzle_temperature: ['205', '220'],
          nozzle_temperature_initial_layer: ['205', '220']
        })
      },
      {
        name: 'Metadata/model_settings.config',
        content: '<config><object id="1"><metadata key="layer_height" value="0.16"/></object></config>'
      }
    ],
    [
      {
        name: 'Metadata/project_settings.config',
        content: JSON.stringify({ layer_height: '0.2', sparse_infill_density: '15%' })
      },
      {
        name: 'Metadata/model_settings.config',
        content: '<config><object id="1"><metadata key="layer_height" value="0.16"/></object></config>'
      },
      {
        name: 'Metadata/print_setting_global.config',
        content: '{}'
      }
    ],
    [
      {
        name: 'Metadata/project_settings.config',
        content: JSON.stringify({ layer_height: '0.2', sparse_infill_density: '15%' })
      },
      {
        name: 'Metadata/model_settings.config',
        content: '<config><object id="1"><metadata key = "layer_height" value="0.16"/><metadata key = "sparse_infill_density" value="10%"/></object></config>'
      }
    ],
    [
      {
        name: 'Metadata/project_settings.config',
        content: JSON.stringify({ layer_height: '0.2', sparse_infill_density: '0%' })
      }
    ],
    [
      {
        name: 'Metadata/project_settings.config',
        content: '{invalid json'
      }
    ],
    [
      {
        name: 'Metadata/project_settings.config',
        content: JSON.stringify({ layer_height: '0.2' })
      },
      {
        name: 'metadata/PROJECT_SETTINGS.CONFIG',
        content: JSON.stringify({ layer_height: '0.16' })
      }
    ],
    [
      {
        name: 'Metadata/print_setting_global.config',
        content: '{}'
      }
    ]
  ]) {
    const filePath =
      await writeTempFile(
        'orca-ambiguous.3mf',
        makeStoredZip(entries)
      )

    const metadata =
      await extractPrintFileMetadata({
        filePath,
        format: '3mf'
      })

    assert.equal(metadata.profileStatus, 'review_required')
    assert.ok(metadata.profileReport)

    const product =
      applyPrintFileMetadataToProduct(
        {
          layer: 0.24,
          infill: 20,
          printProfile: {
            layerHeightMm: 0.24,
            infillPercent: 20,
            support: true,
            nozzleTemperature: 210,
            bedTemperature: 60
          },
          compatibility: { nozzleMm: 0.6 }
        },
        metadata
      )

    for (const key of ['layerHeightMm', 'infillPercent', 'support', 'nozzleTemperature', 'bedTemperature']) {
      assert.equal(product.printProfile[key], metadata.profile[key])
    }
    assert.equal(product.compatibility.nozzleMm, undefined)
    assert.match(product.validationMessage, /Encontrados:.*Ausentes:/i)
    assert.match(product.validationMessage, /Variáveis\/ambíguos:|valores inválidos ou múltiplos valores/i)
  }
})

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'agent-multiplate-auth-secret-local-fixture'
process.env.DATA_ENCRYPTION_KEY = 'agent-multiplate-data-key-local-fixture'
process.env.WEBHOOK_SHARED_SECRET = 'agent-multiplate-webhook-local-fixture'
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { createToken } = await import('../src/auth/token.js')
const { handleAgentPrinterControlCreate } = await import('../src/routes/agents.js')

const tenantId = 'tenant-multiplate'
const token = createToken(
  { id: '101', tenantId, role: 'owner', tokenVersion: 0 },
  { sessionId: 'multiplate-test' }
)
const rows = (...items) => ({ rowCount: items.length, rows: items })

test('slice multi-placa sem escolha responde 400 antes de enfileirar comando', async (t) => {
  const commands = []
  const connect = async () => ({
    async query(sql) {
      const query = String(sql).replace(/\s+/g, ' ').trim().toLowerCase()
      if (['begin', 'commit', 'rollback'].includes(query) || query.startsWith('select set_config')) return rows()
      if (query.includes('from users u')) return rows({
        id: '101', tenant_id: tenantId, name: 'Fixture', email: 'fixture@example.test',
        role: 'owner', status: 'active', token_version: 0
      })
      if (query.startsWith('update refresh_tokens')) return rows()
      if (query.includes('from agents')) return rows({ id: '7', machine_name: 'Fixture Agent' })
      if (query.includes('from agent_printers')) return rows({
        id: '9', agent_id: '7', printer_id: '2', protocol: 'bambu', connection_type: 'network',
        name: 'Fixture printer', ip: '192.168.1.40', port: 8883, status: 'online',
        metadata: { capabilities: { startPrint: true } }
      })
      if (query.includes('from print_jobs j') && query.includes('left join products')) return rows({
        id: '88', order_id: null, external_id: null, product_id: '4', product_name: 'Fixture model',
        printer_id: '2', agent_printer_id: '9', source: 'manual', title: 'Fixture model',
        quantity: 1, priority: 1, status: 'queued', notes: '', slicer_profile_id: null,
        slicer_profile_version: null, slicing_artifact_name: null, slicing_artifact_format: null,
        slicing_artifact_sha256: null, slicing_artifact_size_bytes: null, slicing_artifact_storage_key: null,
        dimensions: '20 x 20 x 20', weight: 20, layer_height: 0.2, infill: 15,
        print_file_name: 'fixture.3mf', print_file_format: '3mf', print_file_hash: 'current-hash',
        print_file_size_bytes: 1024, print_file_storage_key: 'tenant-multiplate/fixture.3mf',
        print_profile: {
          plateOptions: [{ index: 1, name: 'Corpo' }, { index: 2, name: 'Tampa' }],
          plateInventoryHash: 'current-hash'
        },
        compatibility: { nozzleMm: 0.4, materials: ['pla'] }, validation_status: 'validated', validation_message: '',
        catalog_printer_manufacturer: 'Bambu Lab', catalog_printer_model: 'A1 mini',
        printer_volume: '180 x 180 x 180', printer_protocol: 'bambu', printer_nozzle_mm: 0.4,
        printer_min_layer_height: 0.08, printer_max_layer_height: 0.3, filament_material: 'pla'
      })
      if (query.startsWith('insert into agent_commands')) {
        commands.push({ command: 'slice' })
        return rows({ id: '1' })
      }
      throw new Error(`SQL inesperado na fixture multi-placa: ${query}`)
    },
    release() {}
  })
  t.mock.method(pool, 'connect', connect)

  const req = Readable.from([JSON.stringify({ agentPrinterId: '9', printJobId: '88' })])
  req.headers = { authorization: `Bearer ${token}`, 'user-agent': 'Agent multi-plate test' }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(String(body)) }
  }

  await handleAgentPrinterControlCreate(req, res, '7', 'slice')

  assert.equal(res.status, 400)
  assert.match(res.body.error, /selecione uma placa/i)
  assert.deepEqual(commands, [])
})

const sliceNozzleFixture = (t, { printerNozzle, recipeNozzle = 0.6, jobVisible = true } = {}) => {
  const commands = []
  t.mock.method(pool, 'connect', async () => ({
    async query(sql, params = []) {
      const query = String(sql).replace(/\s+/g, ' ').trim().toLowerCase()
      if (['begin', 'commit', 'rollback'].includes(query)) return rows()
      if (query.startsWith('select set_config')) {
        assert.equal(params[0], tenantId)
        return rows()
      }
      if (query.includes('from users u')) return rows({
        id: '101', tenant_id: tenantId, role: 'owner', status: 'active', token_version: 0
      })
      if (query.startsWith('update refresh_tokens')) return rows()
      if (query.includes('from agents')) {
        assert.deepEqual(params, [tenantId, '7'])
        return rows({ id: '7', machine_name: 'Fixture Agent' })
      }
      if (query.includes('from agent_printers')) {
        assert.deepEqual(params, [tenantId, '7', '9'])
        return rows({
          id: '9', agent_id: '7', printer_id: '2', connection_key: 'fixture-printer',
          protocol: 'bambu', connection_type: 'network', name: 'Fixture printer',
          ip: '192.168.1.40', port: 8883, status: 'online',
          metadata: { capabilities: { startPrint: true }, nozzleMm: 0.6 }
        })
      }
      if (query.includes('from print_jobs j') && query.includes('left join products')) {
        assert.deepEqual(params, [tenantId, '88', '2', '9'])
        assert.match(query, /pr\.tenant_id = j\.tenant_id/)
        assert.match(query, /where j\.tenant_id = \$1/)
        if (!jobVisible) return rows()
        return rows({
          id: '88', product_id: '4', printer_id: '2', agent_printer_id: '9',
          title: 'Fixture model', quantity: 1, status: 'queued',
          dimensions: '20 x 20 x 20', weight: 20, layer_height: 0.2, infill: 15,
          print_file_name: 'fixture.3mf', print_file_format: '3mf', print_file_hash: 'current-hash',
          print_file_size_bytes: 1024, print_file_storage_key: 'tenant-multiplate/fixture.3mf',
          print_profile: {}, compatibility: { nozzleMm: recipeNozzle, materials: ['pla'] },
          validation_status: 'validated', catalog_printer_manufacturer: 'Bambu Lab',
          catalog_printer_model: 'A1 mini', printer_volume: '180 x 180 x 180',
          printer_protocol: 'bambu', printer_nozzle_mm: printerNozzle, filament_material: 'pla'
        })
      }
      if (query.startsWith('insert into agent_commands')) {
        assert.equal(params[0], tenantId)
        const command = { id: '1', command: params[2], payload: JSON.parse(params[3]), status: 'pending' }
        commands.push(command)
        return rows(command)
      }
      throw new Error(`SQL inesperado na fixture do bico: ${query}`)
    },
    release() {}
  }))
  return commands
}

const requestSliceWithForgedNozzle = async () => {
  const req = Readable.from([JSON.stringify({
    agentPrinterId: '9', printJobId: '88', tenantId: 'another-tenant',
    nozzleMm: 0.8, printer: { nozzleMm: 0.8 }, job: { compatibility: { nozzleMm: 0.8 } }
  })])
  req.headers = { authorization: `Bearer ${token}`, 'user-agent': 'Agent nozzle test' }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(String(body)) }
  }
  await handleAgentPrinterControlCreate(req, res, '7', 'slice')
  return res
}

test('slice envia bico 0.6 do cadastro e ignora bico e tenant forjados no corpo', async (t) => {
  const commands = sliceNozzleFixture(t, { printerNozzle: '0.6' })
  const res = await requestSliceWithForgedNozzle()
  assert.equal(res.status, 201)
  assert.equal(commands.length, 1)
  assert.equal(commands[0].command, 'slice_print_job')
  assert.equal(commands[0].payload.printer.nozzleMm, 0.6)
  assert.equal(commands[0].payload.job.compatibility.nozzleMm, 0.6)
})

test('slice preserva bico cadastrado ausente ou invalido sem copiar receita ou metadata', async (t) => {
  for (const printerNozzle of [undefined, null, '', 0, -0.4, NaN, Infinity, -Infinity]) {
    await t.test(`cadastro: ${String(printerNozzle)}`, async (t) => {
      const commands = sliceNozzleFixture(t, { printerNozzle })
      const res = await requestSliceWithForgedNozzle()
      if (printerNozzle === Infinity) {
        assert.equal(res.status, 400)
        assert.match(res.body.error, /bico/)
        assert.deepEqual(commands, [])
      } else {
        assert.equal(res.status, 201)
        assert.equal(commands.length, 1)
        assert.equal(Object.hasOwn(commands[0].payload.printer, 'nozzleMm'), false)
      }
    })
  }
})

test('slice nao enfileira bico forjado quando job nao pertence ao vinculo autenticado', async (t) => {
  const commands = sliceNozzleFixture(t, { printerNozzle: 0.6, jobVisible: false })
  const res = await requestSliceWithForgedNozzle()
  assert.equal(res.status, 404)
  assert.deepEqual(commands, [])
})

test('slice bloqueia receita e bico cadastrado divergentes mesmo com corpo forjado', async (t) => {
  const commands = sliceNozzleFixture(t, { printerNozzle: 0.4 })
  const res = await requestSliceWithForgedNozzle()
  assert.equal(res.status, 400)
  assert.match(res.body.error, /bico de 0\.6 mm.*bico de 0\.4 mm/)
  assert.deepEqual(commands, [])
})

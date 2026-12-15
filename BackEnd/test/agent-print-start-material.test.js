import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'agent-start-material-auth-secret-local-fixture'
process.env.DATA_ENCRYPTION_KEY = 'agent-start-material-data-key-local-fixture'
process.env.WEBHOOK_SHARED_SECRET = 'agent-start-material-webhook-local-fixture'
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { createToken } = await import('../src/auth/token.js')
const { handleAgentPrinterControlCreate } = await import('../src/routes/agents.js')

const TENANT_ID = 'tenant-a'
const token = createToken(
  { id: '1', tenantId: TENANT_ID, role: 'owner', tokenVersion: 0 },
  { sessionId: 'session-test' }
)

const rows = (...items) => ({ rowCount: items.length, rows: items })

const makeFixture = ({ jobOverrides = {}, printerOverrides = {} } = {}) => {
  const state = {
    job: { id: '88', status: 'queued', startedAt: null },
    planStatus: 'awaiting_material',
    reservation: null,
    stock: 10,
    commands: [],
    reservationInsertAttempts: 0,
    commandInsertAttempts: 0,
    transactions: []
  }

  const execute = async (sql, params = []) => {
    const query = String(sql).replace(/\s+/g, ' ').trim().toLowerCase()

    if (query === 'begin') {
      state.transactions.push('begin')
      return rows()
    }
    if (query.startsWith('select set_config')) return rows()
    if (query === 'commit') {
      state.transactions.push('commit')
      return rows()
    }
    if (query === 'rollback') {
      state.transactions.push('rollback')
      if (state.transactionSnapshot) {
        Object.assign(state, structuredClone(state.transactionSnapshot))
        delete state.transactionSnapshot
      }
      return rows()
    }
    if (query.includes('from users u')) {
      assert.deepEqual(params, ['1', TENANT_ID, 0, 'session-test'])
      return rows({ id: '1', tenant_id: TENANT_ID, name: 'Fixture', email: 'fixture@example.test', role: 'owner', status: 'active', token_version: 0 })
    }
    if (query.startsWith('update refresh_tokens')) return rows()
    if (query.includes('from agents')) return rows({ id: '7', machine_name: 'Fixture Agent' })
    if (query.includes('from agent_printers')) {
      return rows({
        id: '9', agent_id: '7', printer_id: '2', connection_key: 'fixture-printer',
        protocol: 'octoprint', connection_type: 'network', name: 'Fixture printer',
        ip: '192.168.1.40', port: 80, status: 'online',
        metadata: { capabilities: { startPrint: true } },
        ...printerOverrides
      })
    }
    if (query.includes('from print_jobs j') && query.includes('left join products')) {
      return rows({
        id: '88', order_id: '44', external_id: null, product_id: '4', product_name: 'Fixture model',
        printer_id: '2', agent_printer_id: '9', source: 'manual', title: 'Fixture model',
        quantity: 2, priority: 1, status: state.job.status, notes: '', slicer_profile_id: null,
        slicer_profile_version: null, slicing_artifact_name: null, slicing_artifact_format: null,
        slicing_artifact_sha256: null, slicing_artifact_size_bytes: null, slicing_artifact_storage_key: null,
        dimensions: '20 x 20 x 20', weight: 20, layer_height: 0.2, infill: 15,
        print_file_name: 'fixture.gcode', print_file_format: 'gcode', print_file_hash: 'a'.repeat(64),
        print_file_size_bytes: 1024, print_file_storage_key: 'tenant-a/fixture.gcode',
        print_profile: {}, compatibility: { nozzleMm: 0.4, materials: ['pla'] },
        validation_status: 'validated', validation_message: '',
        catalog_printer_manufacturer: 'Generic', catalog_printer_model: 'Fixture',
        printer_volume: '180 x 180 x 180', printer_protocol: 'octoprint', printer_nozzle_mm: 0.4,
        printer_min_layer_height: 0.08, printer_max_layer_height: 0.3, filament_material: 'pla',
        ...jobOverrides
      })
    }
    if (query.startsWith('select fulfillment_plan_id, order_id from print_jobs')) return rows({ fulfillment_plan_id: '12', order_id: '44' })
    if (query.startsWith('select id from orders') && query.includes('for update')) return rows({ id: '44' })
    if (query.includes('from sales_fulfillment_plans') && query.includes('for update')) return rows({ id: '12', status: state.planStatus })
    if (query.startsWith('select product_id, quantity, fulfillment_plan_id from print_jobs')) {
      return rows({ product_id: '4', quantity: 2, fulfillment_plan_id: '12' })
    }
    if (query.includes('from print_job_material_reservations') && query.includes('for update')) {
      return state.reservation ? rows(state.reservation) : rows()
    }
    if (query.includes('from products where tenant_id')) return rows({ filament_id: '7', weight: 20, cost_breakdown: {} })
    if (query.includes('from filaments') && query.includes('for update')) return rows({ id: '7', remaining_weight: state.stock })
    if (query.includes('sum(reserved_grams)')) return rows({ grams: 0 })
    if (query.startsWith('insert into print_job_material_reservations')) {
      state.reservationInsertAttempts += 1
      state.reservation = { id: '20', filament_id: '7', reserved_grams: params[3], consumed_grams: 0, status: 'active' }
      return rows(state.reservation)
    }
    if (query.startsWith('update sales_fulfillment_plans')) {
      state.planStatus = 'partial_production'
      return rows({ id: '12' })
    }
    if (query.startsWith('update print_jobs') && query.includes("status = 'starting'")) {
      if (state.job.status !== 'queued') return rows()
      state.job.status = 'starting'
      state.job.startedAt ||= 'now'
      return rows({ id: '88' })
    }
    if (query.startsWith('insert into agent_commands')) {
      state.commandInsertAttempts += 1
      const command = { id: String(state.commands.length + 1), command: params[2], payload: JSON.parse(params[3]), status: 'pending', created_at: 'now' }
      state.commands.push(command)
      return rows(command)
    }

    throw new Error(`SQL inesperado na fixture do Agent start: ${query}`)
  }

  const connect = async () => {
    let snapshot
    return {
      async query(sql, params = []) {
        const normalized = String(sql).replace(/\s+/g, ' ').trim().toLowerCase()
        if (normalized === 'begin') snapshot = structuredClone({
          job: state.job, planStatus: state.planStatus, reservation: state.reservation,
          stock: state.stock, commands: state.commands
        })
        if (normalized === 'begin') state.transactionSnapshot = snapshot
        return execute(sql, params)
      },
      release() {}
    }
  }

  return { state, connect }
}

const sendStart = async () => {
  const req = Readable.from([JSON.stringify({ agentPrinterId: '9', printJobId: '88' })])
  req.headers = { authorization: `Bearer ${token}`, 'user-agent': 'Agent start material test' }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(String(body)) }
  }
  await handleAgentPrinterControlCreate(req, res, '7', 'start')
  return res
}

test('Agent start nao cria comando sem material e retoma apos reposicao sem duplicar reserva', async (t) => {
  const { state, connect } = makeFixture()
  t.mock.method(pool, 'connect', connect)

  const blocked = await sendStart()
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /Estoque de filamento insuficiente/)
  assert.equal(state.job.status, 'queued')
  assert.equal(state.reservation, null)
  assert.equal(state.reservationInsertAttempts, 0)
  assert.equal(state.commandInsertAttempts, 0)
  assert.deepEqual(state.commands, [])
  assert.equal(state.transactions.at(-1), 'rollback')

  state.stock = 100
  const resumed = await sendStart()
  assert.equal(resumed.status, 201)
  assert.equal(state.job.status, 'starting')
  assert.equal(state.reservation.reserved_grams, 40)
  assert.equal(state.reservation.status, 'active')
  assert.equal(state.reservationInsertAttempts, 1)
  assert.equal(state.commandInsertAttempts, 1)
  assert.equal(state.commands.length, 1)
  assert.equal(state.commands[0].command, 'start_print')
  assert.equal(state.transactions.at(-1), 'commit')

  const duplicate = await sendStart()
  assert.equal(duplicate.status, 409)
  assert.equal(state.reservation.status, 'active')
  assert.equal(state.reservationInsertAttempts, 1)
  assert.equal(state.commandInsertAttempts, 1)
  assert.equal(state.commands.length, 1)
})

test('Agent start envia a placa do artefato mesmo apos alteracao da receita do produto', async (t) => {
  const { state, connect } = makeFixture({
    printerOverrides: { protocol: 'bambu', port: 8883 },
    jobOverrides: {
      print_file_name: 'project.3mf', print_file_format: '3mf',
      print_profile: { plate: 1, plateIndex: 1, param: 'Metadata/plate_1.gcode' },
      printer_protocol: 'bambu', catalog_printer_manufacturer: 'Bambu Lab', catalog_printer_model: 'A1 mini',
      slicer_profile_id: 'bambu-a1-mini-pla-basic-plate-2-v1', slicer_profile_version: '2.4.2',
      slicing_artifact_name: 'prepared.gcode.3mf', slicing_artifact_format: 'gcode',
      slicing_artifact_sha256: 'b'.repeat(64), slicing_artifact_size_bytes: 2048,
      slicing_artifact_storage_key: 'tenant-a/prepared.gcode.3mf'
    }
  })
  state.stock = 100
  t.mock.method(pool, 'connect', connect)

  const response = await sendStart()

  assert.equal(response.status, 201)
  assert.equal(state.commands.length, 1)
  assert.equal(state.commands[0].command, 'start_print')
  const { job } = state.commands[0].payload
  assert.equal(job.printFile.storageKey, 'tenant-a/prepared.gcode.3mf')
  assert.equal(job.printProfile.plate, 2)
  assert.equal(job.printProfile.plateIndex, 2)
  assert.equal(job.printProfile.param, 'Metadata/plate_2.gcode')
  assert.equal(state.transactions.at(-1), 'commit')
})

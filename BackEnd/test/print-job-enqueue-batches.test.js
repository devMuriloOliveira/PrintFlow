import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
process.env.AUTH_SECRET = 'a'.repeat(32)
process.env.DATA_ENCRYPTION_KEY = 'b'.repeat(32)
process.env.WEBHOOK_SHARED_SECRET = 'c'.repeat(32)
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000'

const { pool } = await import('../src/db/pool.js')
const { env } = await import('../src/config/env.js')
const { handlePrintJobEnqueue } = await import('../src/routes/printJobs.js')
env.allowDemoTenant = true

const rows = (...items) => ({ rowCount: items.length, rows: items })
const enqueue = async (quantity, extra = {}) => {
  const req = Readable.from([JSON.stringify({ productId: 4, printerId: 2, agentPrinterId: 7, quantity, ...extra })])
  req.headers = { 'x-tenant-id': 'tenant-a' }
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(body) }
  }
  await handlePrintJobEnqueue(req, res)
  return res
}

// Real handler, transaction wrapper and inventory service; this stateful double
// does not prove PostgreSQL SQL syntax, locking, RLS or HTTP authorization.
const fixture = ({ recipe = { unitsPerRun: 2 }, stock = 1000, productTenant = 'tenant-a', filamentId = 3 } = {}) => {
  const state = { jobs: [], reservations: [], notifications: [], commits: 0, rollbacks: 0, scopes: [] }
  const attempts = { jobs: 0, reservations: 0 }
  let snapshot
  let nextId = 40
  const query = async (sql, params = []) => {
    const text = sql.replace(/\s+/g, ' ').trim()
    if (text === 'begin') { snapshot = structuredClone(state); return rows() }
    if (text === 'commit') { state.commits += 1; return rows() }
    if (text === 'rollback') {
      Object.assign(state, snapshot, { rollbacks: state.rollbacks + 1 })
      return rows()
    }
    if (text.includes('set_config')) { state.scopes.push(params[0]); return rows() }
    assert.equal(params[0], 'tenant-a', 'all business queries must retain tenant parameters')
    if (text.includes('from products where')) {
      if (productTenant !== params[0]) return rows()
      return rows({ id: 4, name: 'Kit', filament_id: filamentId, weight: 10, cost_breakdown: recipe })
    }
    if (text.includes('from printers where')) return rows({ id: 2, agent_printer_id: 7 })
    if (text.includes('from agent_printers')) return rows({ id: 7 })
    if (text.includes('max(priority)')) return rows({ next_priority: 5 })
    if (text.startsWith('insert into print_jobs')) {
      attempts.jobs += 1
      const job = { id: ++nextId, tenant_id: params[0], product_id: params[1], printer_id: params[2], agent_printer_id: params[3], source: params[4], title: params[5], quantity: params[6], priority: params[7], notes: params[8], status: 'queued' }
      state.jobs.push(job)
      return rows({ id: job.id })
    }
    if (text.includes('from print_job_material_reservations') && text.includes('sum(')) {
      return rows({ grams: state.reservations.reduce((total, item) => total + item.reserved_grams, 0) })
    }
    if (text.includes('from print_job_material_reservations')) return rows()
    if (text.includes('from filaments')) return rows({ id: 3, remaining_weight: stock })
    if (text.startsWith('insert into print_job_material_reservations')) {
      attempts.reservations += 1
      const reservation = { id: state.reservations.length + 1, print_job_id: params[1], filament_id: params[2], reserved_grams: params[3], status: 'active' }
      state.reservations.push(reservation)
      return rows(reservation)
    }
    if (text.startsWith('insert into operational_notifications')) {
      state.notifications.push(params)
      return rows({ id: state.notifications.length })
    }
    if (text.includes('from print_jobs j')) return { rowCount: state.jobs.length, rows: [...state.jobs].sort((a, b) => b.priority - a.priority) }
    throw new Error(`SQL inesperado: ${text}`)
  }
  return { state, attempts, client: { query, release() {} } }
}

test('fila manual divide demanda de cinco em tres lotes de dois e reserva cada execucao', async (t) => {
  const fake = fixture()
  t.mock.method(pool, 'connect', async () => fake.client)
  const result = await enqueue(5)
  assert.equal(result.status, 201)
  assert.deepEqual(result.body.map((job) => job.quantity), [2, 2, 2])
  assert.deepEqual(fake.state.jobs.map((job) => job.priority), [7, 6, 5])
  assert.deepEqual(fake.state.reservations.map((item) => [item.print_job_id, item.reserved_grams]), [[41, 20], [42, 20], [43, 20]])
  assert.match(fake.state.jobs[2].notes, /Execucao 3\/3/)
  assert.equal(fake.state.commits, 2) // mutation, then existing list response
  assert.equal(fake.state.rollbacks, 0)
})

test('demanda menor que lote ainda cria uma execucao completa', async (t) => {
  const fake = fixture({ recipe: { unitsPerRun: 4 } })
  t.mock.method(pool, 'connect', async () => fake.client)
  await enqueue(1)
  assert.deepEqual(fake.state.jobs.map((job) => job.quantity), [4])
  assert.deepEqual(fake.state.reservations.map((item) => item.reserved_grams), [40])
})

test('receita legada usa batchQuantity e receita ausente ou invalida produz unidade por execucao', async (t) => {
  for (const [recipe, expected] of [[{ batchQuantity: 2 }, [2, 2]], [{}, [1, 1, 1]], [{ unitsPerRun: 0, batchQuantity: 2 }, [1, 1, 1]]]) {
    const fake = fixture({ recipe })
    t.mock.method(pool, 'connect', async () => fake.client)
    await enqueue(3)
    assert.deepEqual(fake.state.jobs.map((job) => job.quantity), expected)
  }
})

test('falha de estoque no segundo lote reverte todos os jobs e reservas', async (t) => {
  const fake = fixture({ stock: 30 })
  t.mock.method(pool, 'connect', async () => fake.client)
  await assert.rejects(enqueue(5), /Estoque de filamento insuficiente/)
  assert.deepEqual(fake.state.jobs, [])
  assert.deepEqual(fake.state.reservations, [])
  assert.equal(fake.state.commits, 0)
  assert.equal(fake.state.rollbacks, 1)
  assert.equal(fake.attempts.jobs, 2)
  assert.equal(fake.attempts.reservations, 1)
})

test('mais de cem execucoes sao rejeitadas antes de inserir ou reservar', async (t) => {
  const fake = fixture()
  t.mock.method(pool, 'connect', async () => fake.client)
  await assert.rejects(enqueue(201), /100 execucoes/)
  assert.deepEqual(fake.state.jobs, [])
  assert.deepEqual(fake.state.reservations, [])
  assert.equal(fake.attempts.jobs, 0)
})

test('receita sem filamento preserva lotes na fila e notifica a reserva pendente por job', async (t) => {
  const fake = fixture({ filamentId: null })
  t.mock.method(pool, 'connect', async () => fake.client)
  const result = await enqueue(5)
  assert.equal(result.status, 201)
  assert.deepEqual(fake.state.jobs.map((job) => job.quantity), [2, 2, 2])
  assert.deepEqual(fake.state.reservations, [])
  assert.equal(fake.state.notifications.length, 3)
  assert.equal(fake.state.rollbacks, 0)
})

test('produto de outro tenant nao cria jobs nem reservas', async (t) => {
  const fake = fixture({ productTenant: 'tenant-b' })
  t.mock.method(pool, 'connect', async () => fake.client)
  await assert.rejects(enqueue(5), /Registro nao encontrado/)
  assert.deepEqual(fake.state.jobs, [])
  assert.deepEqual(fake.state.reservations, [])
})

test('rendimento acima de mil e rejeitado sem truncar unitsPerRun nem batchQuantity legado', async (t) => {
  for (const recipe of [{ unitsPerRun: 1001 }, { batchQuantity: 1001 }, { unitsPerRun: 1000.5 }]) {
    const fake = fixture({ recipe, stock: 100000 })
    t.mock.method(pool, 'connect', async () => fake.client)
    await assert.rejects(enqueue(1), /Rendimento.*1000 unidades/)
    assert.equal(fake.attempts.jobs, 0)
    assert.deepEqual(fake.state.reservations, [])
  }
})

test('rendimento de mil preserva declaracao completa em um unico lote', async (t) => {
  const fake = fixture({ recipe: { unitsPerRun: 1000 }, stock: 100000 })
  t.mock.method(pool, 'connect', async () => fake.client)
  await enqueue(1)
  assert.deepEqual(fake.state.jobs.map((job) => job.quantity), [1000])
  assert.deepEqual(fake.state.reservations.map((item) => item.reserved_grams), [10000])
})

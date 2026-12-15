import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = ''
process.env.ALLOW_DEMO_TENANT = 'true'

const { getTenantData } = await import('../src/data.js')
const { handlePrintJobEnqueue } = await import('../src/routes/printJobs.js')

const enqueue = async (quantity, tenant = 'batch-local') => {
  const req = Readable.from([JSON.stringify({ productId: 4, printerId: 2, quantity })])
  req.headers = { 'x-tenant-id': tenant }
  const res = {
    writeHead(status) { this.status = status },
    end(body) { this.body = JSON.parse(body) }
  }
  await handlePrintJobEnqueue(req, res)
  return res
}

test('fallback local cria lotes completos com IDs distintos e preserva resposta e fila anterior', async (t) => {
  const data = getTenantData('batch-local')
  data.products = [{ id: '4', name: 'Kit', costBreakdown: { unitsPerRun: 2 } }]
  data.printers = [{ id: '2', name: 'A1 mini' }]
  data.printJobs = [{ id: 'existing', printerId: '2', status: 'queued', quantity: 1, priority: 1 }]
  t.mock.method(Math, 'random', () => 0)
  const result = await enqueue(5)
  assert.equal(result.status, 201)
  assert.deepEqual(result.body.map((job) => job.quantity), [2, 2, 2, 1])
  assert.deepEqual(result.body.map((job) => job.priority), [4, 3, 2, 1])
  assert.equal(new Set(data.printJobs.map((job) => job.id)).size, 4)
  assert.equal(getTenantData('batch-local-other').printJobs.length, 0)
})

test('fallback local usa lote unitario sem declaracao e rejeita excesso sem mudar fila', async () => {
  const data = getTenantData('batch-local-default')
  data.products = [{ id: '4', name: 'Unitario' }]
  data.printers = [{ id: '2', name: 'A1 mini' }]
  data.printJobs = []
  await enqueue(2, 'batch-local-default')
  assert.deepEqual(data.printJobs.map((job) => job.quantity), [1, 1])
  await assert.rejects(enqueue(101, 'batch-local-default'), /100 execucoes/)
  assert.equal(data.printJobs.length, 2)
})

test('fallback local rejeita rendimento acima de mil antes de alterar fila', async () => {
  const data = getTenantData('batch-local-overflow')
  data.printers = [{ id: '2', name: 'A1 mini' }]
  data.printJobs = []
  for (const costBreakdown of [{ unitsPerRun: 1001 }, { batchQuantity: 1001 }]) {
    data.products = [{ id: '4', name: 'Lote', costBreakdown }]
    await assert.rejects(enqueue(1, 'batch-local-overflow'), /Rendimento.*1000 unidades/)
    assert.deepEqual(data.printJobs, [])
  }
})

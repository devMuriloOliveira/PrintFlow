import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = ''
process.env.ALLOW_DEMO_TENANT = 'false'
process.env.AUTH_SECRET = 'orders-period-auth-secret-local-fixture'
process.env.DATA_ENCRYPTION_KEY = 'orders-period-data-key-local-fixture'
process.env.WEBHOOK_SHARED_SECRET = 'orders-period-webhook-local-fixture'

const { handleRequest } = await import('../src/routes/index.js')
const { registerUser, createSession } = await import('../src/repositories/authRepository.js')
const { createToken } = await import('../src/auth/token.js')
const { getTenantData } = await import('../src/data.js')

const request = async (path, token, headers = {}) => {
  const req = Readable.from([])
  req.method = 'GET'
  req.url = path
  req.headers = { host: 'localhost:3333', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }
  req.socket = { remoteAddress: '127.0.0.38' }
  const res = new EventEmitter()
  res.setHeader = () => {}
  res.writeHead = (status) => { res.status = status }
  res.end = (chunk) => { res.body = chunk ? JSON.parse(String(chunk)) : null; res.emit('finish') }
  await handleRequest(req, res)
  return res
}

test('vendas filtra meses nao consecutivos antes de resumir e paginar e preserva empresa e historico legado', async () => {
  assert.equal((await request('/api/orders?year=2026&months=1')).status, 401)
  assert.equal((await request('/api/orders/summary?year=2026&months=1')).status, 401)
  const user = await registerUser({ name: 'Vendas A', email: 'orders-period-a@example.test', password: 'SenhaForte1!', company: 'Vendas A' })
  const other = await registerUser({ name: 'Vendas B', email: 'orders-period-b@example.test', password: 'SenhaForte1!', company: 'Vendas B' })
  const token = createToken(user, await createSession(user))
  const otherToken = createToken(other, await createSession(other))
  const order = (id, date, gross, status = 'Novo') => ({ id, date, gross, net: gross - 10, profit: 20, fee: 5, shipping: 5, status, product: id, marketplace: 'Venda direta', salesChannel: 'direct', clientId: 'client-a' })
  getTenantData(user.tenantId).orders.push(
    order('jan', '01/01/2026', 100), order('fev', '01/02/2026', 200), order('mar', '31/03/2026', 300),
    order('antigo', '01/01/2025', 999), order('cancelado', '15/03/2026', 50, 'Cancelado'),
    order('utc-mar', '2026-02-28T23:30:00-03:00', 60), order('abril', '2026-03-31T23:30:00-03:00', 900)
  )
  getTenantData(other.tenantId).orders.push(order('outra-empresa', '01/01/2026', 5000))
  const summary = await request('/api/orders/summary?year=2026&months=3,1', token, { 'x-tenant-id': other.tenantId })
  assert.equal(summary.status, 200)
  assert.equal(summary.body.orderCount, 3)
  assert.equal(summary.body.gross, 460)
  assert.equal(summary.body.ticket, 460 / 3)
  assert.equal(summary.body.cancelledCount, 1)
  assert.equal(summary.body.cancelledGross, 50)
  assert.deepEqual(summary.body.daily.map((row) => row.key), ['2026-01-01', '2026-03-01', '2026-03-15', '2026-03-31'])
  assert.deepEqual(summary.body.options.products, ['cancelado', 'jan', 'mar', 'utc-mar'])
  const page = await request('/api/orders?year=2026&months=1,3&limit=1&offset=1', token)
  assert.equal(page.status, 200)
  assert.equal(page.body.total, 4)
  assert.equal(page.body.items.length, 1)
  assert.equal(page.body.items[0].id, 'mar')
  const onlyPeriod = await request('/api/orders?year=2026&months=2', token)
  assert.equal(onlyPeriod.body.total, 1)
  assert.deepEqual(onlyPeriod.body.items.map((item) => item.id), ['fev'])
  const daily = await request('/api/orders?limit=25&from=2026-03-31&to=2026-03-31&clientId=client-a', token)
  assert.deepEqual(daily.body.items.map((item) => item.id), ['mar'])
  assert.equal((await request('/api/orders/summary?year=2026&months=1', otherToken)).body.gross, 5000)
  assert.equal((await request('/api/orders/summary', token)).body.orderCount, 6)
  assert.equal((await request('/api/orders', token)).body.length, 7)
  for (const path of ['/api/orders', '/api/orders/summary']) {
    for (const query of ['year=2026', 'months=1', 'year=26&months=1', 'year=2026&months=0', 'year=2026&months=13', 'year=2026&months=1,1', 'year=2026&months=', 'year=2026&months=1,', 'year=2026&months=1.5', 'year=2026&months=1&months=3', 'year=2026&year=2025&months=1', 'year=2026&month=1']) {
      assert.equal((await request(`${path}?${query}`, token)).status, 400, `${path}?${query}`)
    }
  }
})

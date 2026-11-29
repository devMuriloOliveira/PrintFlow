import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.DATABASE_URL = ''
process.env.ALLOW_DEMO_TENANT = 'false'
process.env.AUTH_SECRET = 'dashboard-period-auth-secret-local-fixture'
process.env.DATA_ENCRYPTION_KEY = 'dashboard-period-data-key-local-fixture'
process.env.WEBHOOK_SHARED_SECRET = 'dashboard-period-webhook-local-fixture'

const { handleRequest } = await import('../src/routes/index.js')
const { registerUser, createSession } = await import('../src/repositories/authRepository.js')
const { createToken } = await import('../src/auth/token.js')
const { getTenantData } = await import('../src/data.js')

const request = async (path, token, headers = {}) => {
  const req = Readable.from([])
  req.method = 'GET'
  req.url = path
  req.headers = { host: 'localhost:3333', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }
  req.socket = { remoteAddress: '127.0.0.37' }
  const res = new EventEmitter()
  res.setHeader = () => {}
  res.writeHead = (status) => { res.status = status }
  res.end = (chunk) => { res.body = chunk ? JSON.parse(String(chunk)) : null; res.emit('finish') }
  await handleRequest(req, res)
  return res
}

test('dashboard HTTP valida periodo, exige sessao e mantem isolamento entre empresas', async () => {
  const denied = await request('/api/dashboard-summary?year=2026&month=1')
  assert.equal(denied.status, 401)
  const user = await registerUser({ name: 'Dashboard A', email: 'dashboard-period-a@example.test', password: 'SenhaForte1!', company: 'Dashboard A' })
  const other = await registerUser({ name: 'Dashboard B', email: 'dashboard-period-b@example.test', password: 'SenhaForte1!', company: 'Dashboard B' })
  const token = createToken(user, await createSession(user))
  const otherToken = createToken(other, await createSession(other))
  getTenantData(user.tenantId).orders.push(
    { gross: 100, date: '01/01/2026', status: 'Novo' },
    { gross: 200, date: '01/02/2026', status: 'Novo' },
    { gross: 999, date: '01/01/2025', status: 'Novo' }
  )
  getTenantData(other.tenantId).orders.push({ gross: 5000, date: '01/01/2026', status: 'Novo' })
  const response = await request('/api/dashboard-summary?year=2026&month=1', token, { 'x-tenant-id': other.tenantId })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.period, { year: 2026, month: 1, months: [1] })
  assert.equal(response.body.totals.revenue, 100)
  assert.deepEqual(response.body.monthlyRevenue.slice(0, 2), [100, 200])
  const otherResponse = await request('/api/dashboard-summary?year=2026&month=1', otherToken)
  assert.equal(otherResponse.body.totals.revenue, 5000)
  const february = await request('/api/dashboard-summary?year=2026&month=2', token)
  assert.equal(february.body.totals.revenue, 200)
  const multiple = await request('/api/dashboard-summary?year=2026&months=2,1', token)
  assert.equal(multiple.status, 200)
  assert.deepEqual(multiple.body.period, { year: 2026, month: 1, months: [1, 2] })
  assert.equal(multiple.body.totals.revenue, 300)
  const defaults = await request('/api/dashboard-summary', token)
  assert.equal(defaults.status, 200)
  const now = new Date()
  assert.deepEqual(defaults.body.period, { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, months: [now.getUTCMonth() + 1] })
  for (const query of ['year=2026&month=13', 'year=abc&month=1', 'year=&month=1', 'year=2026&month=', 'year=2026&month=1&month=2', 'year=2026&year=2025&month=1', 'year=2026&months=', 'year=2026&months=1,1', 'year=2026&months=1&months=3', 'year=2026&month=1&months=1,3']) {
    const invalid = await request(`/api/dashboard-summary?${query}`, token)
    assert.equal(invalid.status, 400, query)
  }
})

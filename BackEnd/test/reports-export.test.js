import test from 'node:test'
import assert from 'node:assert/strict'
import ExcelJS from 'exceljs'
import { csvReport, workbookReport, loadReportWithClient } from '../src/routes/reports.js'

const emptyReport = () => ({ orders: [], expenses: [], products: [], filaments: [], printers: [], marketplaces: [], clients: [], goals: [], printJobs: [], integrations: [], movements: [], simulations: [], history: [] })

test('Produtos exports period performance in CSV and XLSX instead of catalog prices', async () => {
  const report = emptyReport()
  report.products.push({ name: 'Vaso', sku: 'VASO-1', orders: 3, quantity: 7, revenue: 350, profit: 125 })
  const filters = { from: '2026-09-01', to: '2026-09-30' }
  const csv = csvReport(report, filters, 'produtos')
  assert.match(csv, /"Nome";"SKU";"Pedidos";"Quantidade";"Faturamento";"Lucro registrado"/)
  assert.match(csv, /"Vaso";"VASO-1";"3";"7";"350";"125"/)
  assert.doesNotMatch(csv, /"Preco"|"Custo"|"Margem"/)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await workbookReport(report, filters, 'produtos'))
  const sheet = workbook.getWorksheet('Produtos')
  assert.deepEqual(sheet.getRow(4).values.slice(1), ['Nome', 'SKU', 'Pedidos', 'Quantidade', 'Faturamento', 'Lucro registrado'])
  assert.deepEqual(sheet.getRow(5).values.slice(1), ['Vaso', 'VASO-1', 3, 7, 350, 125])
  assert.equal(sheet.getCell('E5').numFmt, 'R$ #,##0.00')
})

test('Produtos export uses the same unpaginated product performance as the report summary', async () => {
  const calls = []
  const performance = Array.from({ length: 125 }, (_, index) => ({ name: `Vaso ${index}`, sku: `VASO-${index}`, orders: 3, quantity: 7, revenue: 350, profit: 125 }))
  const client = { query: async (sql, params) => {
    calls.push({ sql, params })
    return { rows: sql.includes('as sales_totals') ? [{ products: performance }] : [] }
  } }
  const report = await loadReportWithClient(client, 'tenant-a', { from: '2026-09-01', to: '2026-09-30', marketplace: 'Loja', channel: 'marketplace' }, 'produtos')
  assert.deepEqual(report.products, performance)
  const summaryQuery = calls.find((call) => call.sql.includes('as sales_totals'))
  assert.deepEqual(summaryQuery.params.slice(0, 6), ['tenant-a', '2026-09-01', '2026-09-30', 'Loja', '', 'marketplace'])
})

test('exportação de estoque aplica tipo e busca ao consultar o tenant', async () => {
  const calls = []
  await loadReportWithClient({ query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] } } }, 'tenant-a', { from: '2026-01-01', to: '2026-01-31', inventoryResource: 'filaments', inventoryType: 'out', inventorySearch: 'PLA' }, 'estoque')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].params, ['tenant-a', '2026-01-01', '2026-01-31', 'filaments', 'out', '%PLA%'])
  assert.match(calls[0].sql, /im\.movement_type/)
  assert.match(calls[0].sql, /ilike/i)
})

test('exportação de histórico aplica tipo e busca antes de gerar arquivo', async () => {
  const calls = []
  await loadReportWithClient({ query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] } } }, 'tenant-a', { from: '2026-01-01', to: '2026-01-31', historyResource: 'products', historySearch: 'vaso' }, 'historico')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].params, ['tenant-a', '2026-01-01', '2026-01-31', 'products', '%vaso%'])
  assert.match(calls[0].sql, /h\.tenant_id = \$1/)
  assert.match(calls[0].sql, /ilike/i)
})

test('financial XLSX includes readable headers, filters and typed financial cells', async () => {
  const report = emptyReport()
  report.orders.push({ date: '2026-09-17', channel: 'direct', marketplace: 'Venda direta', product: 'Peça teste', quantity: 2, gross: 100, fee: 10, shipping: 5, net: 85, profit: -15 })
  const output = await workbookReport(report, { from: '2026-09-01', to: '2026-09-30' })
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(output)
  const sales = workbook.getWorksheet('Vendas')
  assert.equal(workbook.getWorksheet('Resumo').getCell('A1').value, 'Filamind · Resumo')
  assert.equal(sales.getCell('A4').value, 'Data')
  assert.equal(sales.autoFilter, 'A4:J4')
  assert.equal(sales.getCell('F5').numFmt, 'R$ #,##0.00')
  assert.equal(sales.getCell('J5').font.color.argb, 'FFB42318')
  assert.equal(sales.getCell('A5').numFmt, 'dd/mm/yyyy')
})

test('section XLSX exports only the selected report data', async () => {
  const report = emptyReport()
  report.movements.push({ resource_name: 'PLA preto', resource: 'filaments', movement_type: 'out', quantity: 20, previous_quantity: 100, resulting_quantity: 80, reason: 'Producao', created_at: '2026-09-20T10:00:00' })
  report.history.push({ resource: 'products', resource_id: '10', source: 'resource', snapshot: { cost: 12 }, created_at: '2026-09-20T11:00:00' })
  const output = await workbookReport(report, { from: '2026-09-01', to: '2026-09-30' }, 'estoque')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(output)
  assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), ['Estoque'])
  assert.equal(workbook.getWorksheet('Estoque').getCell('A5').value, 'PLA preto')
})

test('section CSV excludes records from reports that were not selected', () => {
  const report = emptyReport()
  report.orders.push({ date: '2026-09-17', channel: 'direct', marketplace: 'Venda direta', product: 'Peca teste', quantity: 1, gross: 50, fee: 0, shipping: 0, net: 50, profit: 20 })
  report.history.push({ resource: 'products', resource_id: '10', source: 'resource', snapshot: { cost: 12 }, created_at: '2026-09-20T11:00:00' })
  const output = csvReport(report, { from: '2026-09-01', to: '2026-09-30' }, 'historico')
  assert.match(output, /Registro de custos e precos/)
  assert.match(output, /products/)
  assert.doesNotMatch(output, /Peca teste/)
  assert.doesNotMatch(output, /Vendas/)
})

import ExcelJS from 'exceljs'
import { getAuthUser } from './auth.js'
import { hasDatabase, withTenant } from '../db/pool.js'
import { sendBuffer, sendJson, sendText } from '../http/response.js'
import { writeAuditEvent } from '../services/operationalEvents.js'
import { decryptField } from '../security/crypto.js'
import { getReportSummary, loadReportSummaryWithClient, normalizeReportSummaryOptions } from '../repositories/reportSummaryRepository.js'

const csvCell = (value) => `"${String(value ?? '').replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"`
const dateValue = (value, fallback) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : fallback
const filenameDate = () => new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')

export const loadReportWithClient = async (client, tenantId, filters, section = 'complete') => {
  const selected = (name) => section === 'complete' || section === name
  const queryWhen = (enabled, text, params) => enabled ? client.query(text, params) : Promise.resolve({ rows: [] })
  const ordersParams = [tenantId, filters.from, filters.to]
  const orderWhere = ['sr.tenant_id = $1', 'sr.order_date >= $2', "sr.order_date < ($3::date + interval '1 day')"]
  if (filters.marketplace) { ordersParams.push(filters.marketplace); orderWhere.push(`sr.marketplace = $${ordersParams.length}`) }
  if (filters.product) { ordersParams.push(filters.product); orderWhere.push(`sr.product = $${ordersParams.length}`) }
  if (filters.channel) { ordersParams.push(filters.channel); orderWhere.push(`sr.channel = $${ordersParams.length}`) }
  const expensesParams = [tenantId, filters.from, filters.to]
  const expenseWhere = ['e.tenant_id = $1', "coalesce(e.status, '') <> 'Cancelado'", 'e.expense_date >= $2', 'e.expense_date <= $3']
  if (filters.category) { expensesParams.push(filters.category); expenseWhere.push(`e.category = $${expensesParams.length}`) }
  const [orders, expenses, products, filaments, printers, marketplaces, clients, goals, printJobs, integrations, movements, simulations, history] = await Promise.all([
    queryWhen(selected('financeiro') || selected('produtos'), `
      with sales_rows as (
        select o.tenant_id, o.id, o.order_date, coalesce(m.name, case when (case when o.marketplace_id is null then 'direct' else coalesce(nullif(o.sales_channel, ''), 'marketplace') end) = 'direct' then 'Venda direta' else 'Sem marketplace' end) as marketplace,
          case when o.marketplace_id is null or lower(coalesce(m.name, '')) = 'manual' then 'direct' else coalesce(nullif(o.sales_channel, ''), 'marketplace') end as channel,
          o.product_name as product, o.quantity, o.gross, o.fee, o.shipping, o.net, o.profit
        from orders o
        left join marketplaces m on m.id = o.marketplace_id and m.tenant_id = o.tenant_id
        where o.tenant_id = $1 and coalesce(o.status, '') <> 'Cancelado'

        union all

        select s.tenant_id, s.id, s.sold_at as order_date, coalesce(m.name, s.platform) as marketplace, 'marketplace' as channel,
          s.product_name as product, s.quantity, s.gross, s.marketplace_fee as fee, s.shipping, s.net, s.profit
        from tracked_sales s
        left join marketplaces m on m.id = s.marketplace_id and m.tenant_id = s.tenant_id
        where s.tenant_id = $1 and coalesce(s.status, '') <> 'Cancelado'
      )
      select to_char(sr.order_date, 'YYYY-MM-DD') as date, sr.marketplace, sr.channel, sr.product, sr.quantity,
        sr.gross, sr.fee, sr.shipping, sr.net, sr.profit
      from sales_rows sr
      where ${orderWhere.join(' and ')}
      order by sr.order_date, sr.id
    `, ordersParams),
    queryWhen(selected('financeiro'), `select to_char(e.expense_date, 'YYYY-MM-DD') as date, e.description, e.category, e.supplier, e.amount, e.payment, e.recurrence, e.status, to_char(e.next_due_date, 'YYYY-MM-DD') as next_due_date, e.notes from expenses e where ${expenseWhere.join(' and ')} order by e.expense_date, e.id`, expensesParams),
    queryWhen(section === 'complete', `select name, sku, category, price, cost, profit, margin from products where tenant_id = $1 order by name`, [tenantId]),
    queryWhen(section === 'complete', `select name, maker, material, type, color, initial_weight, remaining_weight, min_stock_weight, cost, supplier, purchase_date, status from filaments where tenant_id = $1 order by name`, [tenantId]),
    queryWhen(section === 'complete', `select name, code, maker, model, power_w, accumulated_hours, status, location, volume, default_filament from printers where tenant_id = $1 order by name`, [tenantId]),
    queryWhen(section === 'complete', `select name, platform, commission, fixed, financial, ads, others, active, connection_status from marketplaces where tenant_id = $1 order by name`, [tenantId]),
    queryWhen(section === 'complete', `select c.name, c.email, c.phone, c.origin, c.status, count(o.id) filter (where o.sales_channel = 'direct' or (o.sales_channel is null and lower(coalesce(m.name, '')) = 'manual'))::int as orders, coalesce(sum(o.gross) filter (where o.sales_channel = 'direct' or (o.sales_channel is null and lower(coalesce(m.name, '')) = 'manual')), 0) as revenue, coalesce(avg(o.gross) filter (where o.sales_channel = 'direct' or (o.sales_channel is null and lower(coalesce(m.name, '')) = 'manual')), 0) as ticket, max(o.order_date) filter (where o.sales_channel = 'direct' or (o.sales_channel is null and lower(coalesce(m.name, '')) = 'manual')) as last_order from clients c left join orders o on o.client_id = c.id and o.tenant_id = $1 and coalesce(o.status, '') <> 'Cancelado' left join marketplaces m on m.id = o.marketplace_id and m.tenant_id = o.tenant_id where c.tenant_id = $1 group by c.id order by c.name`, [tenantId]),
    queryWhen(section === 'complete', `select name, current_value, target_value, status, period_start, period_end from goals where tenant_id = $1 order by created_at`, [tenantId]),
    queryWhen(section === 'complete', `select j.title, j.source, j.quantity, j.priority, j.status, j.scheduled_at, j.started_at, j.completed_at, coalesce(p.name, j.title) as product from print_jobs j left join products p on p.id = j.product_id and p.tenant_id = j.tenant_id where j.tenant_id = $1 order by j.created_at`, [tenantId]),
    queryWhen(section === 'complete', `select platform, connection_name, status, token_expires_at, last_sync_at, last_error from marketplace_integrations where tenant_id = $1 order by created_at`, [tenantId]),
    queryWhen(selected('estoque'), `select coalesce(p.name, f.name, '') as resource_name, im.resource, im.movement_type, im.quantity, im.previous_quantity, im.resulting_quantity, im.reason, im.created_at from inventory_movements im left join filaments f on im.resource = 'filaments' and f.id = im.resource_id and f.tenant_id = im.tenant_id left join products p on im.resource = 'products' and p.id = im.resource_id and p.tenant_id = im.tenant_id where im.tenant_id = $1 and im.created_at >= $2::date and im.created_at < ($3::date + interval '1 day') and ($4::text is null or im.resource = $4) and ($5::text is null or im.movement_type = $5) and ($6::text is null or coalesce(p.name, f.name, '') ilike $6 or coalesce(im.reason, '') ilike $6) order by im.created_at desc, im.id desc`, [tenantId, filters.from, filters.to, filters.inventoryResource || null, filters.inventoryType || null, filters.inventorySearch ? `%${filters.inventorySearch}%` : null]),
    queryWhen(section === 'complete', `select name, price_per_kg, weight, duration_minutes, energy_enabled, energy_rate, watts, margin, direct_cost, suggested_price, created_at from calculator_simulations where tenant_id = $1 and created_at >= $2::date and created_at < ($3::date + interval '1 day') order by created_at`, [tenantId, filters.from, filters.to]),
    queryWhen(selected('historico'), `select h.resource, h.resource_id, h.snapshot, h.source, h.created_at from financial_history h left join products p on h.resource = 'products' and p.id::text = h.resource_id and p.tenant_id = h.tenant_id left join filaments f on h.resource = 'filaments' and f.id::text = h.resource_id and f.tenant_id = h.tenant_id left join printers pr on h.resource = 'printers' and pr.id::text = h.resource_id and pr.tenant_id = h.tenant_id left join marketplaces m on h.resource = 'marketplaces' and m.id::text = h.resource_id and m.tenant_id = h.tenant_id where h.tenant_id = $1 and h.created_at >= $2::date and h.created_at < ($3::date + interval '1 day') and ($4::text is null or h.resource = $4) and ($5::text is null or coalesce(p.name, f.name, pr.name, m.name, '') ilike $5 or h.resource_id ilike $5) order by h.created_at desc, h.id desc`, [tenantId, filters.from, filters.to, filters.historyResource || null, filters.historySearch ? `%${filters.historySearch}%` : null])
  ])
  const productPerformance = section === 'produtos'
    ? (await loadReportSummaryWithClient(client, tenantId, { ...filters, section: 'financeiro' })).products
    : null
  return {
    orders: orders.rows,
    expenses: expenses.rows,
    products: productPerformance || (filters.product ? products.rows.filter((row) => row.name === filters.product) : products.rows),
    filaments: filaments.rows,
    printers: printers.rows,
    marketplaces: marketplaces.rows,
    clients: clients.rows.map((row) => ({ ...row, name: decryptField(row.name), email: decryptField(row.email), phone: decryptField(row.phone) })),
    goals: goals.rows,
    printJobs: printJobs.rows,
    integrations: integrations.rows,
    movements: movements.rows,
    simulations: simulations.rows,
    history: history.rows
  }
}
const loadReport = (tenantId, filters, section) => withTenant(tenantId, (client) => loadReportWithClient(client, tenantId, filters, section))

const summaryRows = (report) => {
  const sum = (field, rows) => rows.reduce((total, row) => total + Number(row[field] || 0), 0)
  const gross = sum('gross', report.orders); const net = sum('net', report.orders); const fees = sum('fee', report.orders)
  const shipping = sum('shipping', report.orders); const expenses = sum('amount', report.expenses); const profit = sum('profit', report.orders) - expenses
  return [['Indicador', 'Valor'], ['Faturamento bruto', gross], ['Receita liquida', net], ['Taxas', fees], ['Frete', shipping], ['Despesas operacionais', expenses], ['Lucro liquido', profit], ['Margem liquida', gross ? `${(profit / gross * 100).toFixed(2)}%` : '0%'], ['Pedidos', report.orders.length]]
}

export const csvReport = (report, filters, section = 'complete') => {
  const titles = { financeiro: 'Resultado financeiro', produtos: 'Produtos e vendas', estoque: 'Movimentacoes de estoque', historico: 'Registro de custos e precos', complete: 'Relatorio completo' }
  const lines = [[`Filamind - ${titles[section] || titles.complete}`], ['Periodo', filters.from, filters.to]]
  const appendSales = () => {
    lines.push([], ['Vendas'], ['Data', 'Canal', 'Marketplace', 'Produto', 'Quantidade', 'Bruto', 'Taxas', 'Frete', 'Liquido', 'Lucro'])
    for (const row of report.orders) lines.push([row.date, row.channel, row.marketplace, row.product, row.quantity, row.gross, row.fee, row.shipping, row.net, row.profit])
  }
  const appendProducts = () => {
    if (section === 'produtos') {
      lines.push([], ['Produtos'], ['Nome', 'SKU', 'Pedidos', 'Quantidade', 'Faturamento', 'Lucro registrado'])
      for (const row of report.products) lines.push([row.name, row.sku, row.orders, row.quantity, row.revenue, row.profit])
      return
    }
    lines.push([], ['Produtos'], ['Nome', 'SKU', 'Categoria', 'Preco', 'Custo', 'Lucro', 'Margem'])
    for (const row of report.products) lines.push([row.name, row.sku, row.category, row.price, row.cost, row.profit, row.margin])
  }
  if (section === 'financeiro' || section === 'complete') {
    lines.push(['Filtros comerciais', filters.marketplace || 'Todos', filters.product || 'Todos', filters.channel || 'Todos'], ['Categoria de despesa', filters.category || 'Todas'], [], ...summaryRows(report))
    appendSales()
    lines.push([], ['Despesas'], ['Data', 'Descricao', 'Categoria', 'Fornecedor', 'Valor', 'Pagamento', 'Recorrencia', 'Status', 'Proximo vencimento', 'Observacoes'])
    for (const row of report.expenses) lines.push([row.date, row.description, row.category, row.supplier, row.amount, row.payment, row.recurrence, row.status, row.next_due_date, row.notes])
  }
  if (section === 'produtos' || section === 'complete') {
    if (section === 'produtos') appendSales()
    appendProducts()
  }
  if (section === 'estoque' || section === 'complete') {
    lines.push([], ['Movimentacoes de estoque'], ['Recurso', 'Tipo de recurso', 'Movimento', 'Quantidade', 'Saldo anterior', 'Saldo resultante', 'Motivo', 'Data'])
    for (const row of report.movements) lines.push([row.resource_name, row.resource, row.movement_type, row.quantity, row.previous_quantity, row.resulting_quantity, row.reason, row.created_at])
  }
  if (section === 'historico' || section === 'complete') {
    lines.push([], ['Registro de custos e precos'], ['Recurso', 'ID recurso', 'Origem', 'Valores registrados', 'Data'])
    for (const row of report.history) lines.push([row.resource, row.resource_id, row.source, JSON.stringify(row.snapshot || {}), row.created_at])
  }
  if (section === 'complete') {
    lines.push([], ['Filamentos'], ['Nome', 'Fabricante', 'Material', 'Tipo', 'Cor', 'Peso inicial', 'Peso restante', 'Estoque minimo', 'Custo', 'Fornecedor', 'Data compra', 'Status'])
    for (const row of report.filaments) lines.push([row.name, row.maker, row.material, row.type, row.color, row.initial_weight, row.remaining_weight, row.min_stock_weight, row.cost, row.supplier, row.purchase_date, row.status])
    lines.push([], ['Impressoras'], ['Nome', 'Codigo', 'Fabricante', 'Modelo', 'Potencia W', 'Horas acumuladas', 'Status', 'Localizacao', 'Volume', 'Filamento padrao'])
    for (const row of report.printers) lines.push([row.name, row.code, row.maker, row.model, row.power_w, row.accumulated_hours, row.status, row.location, row.volume, row.default_filament])
    lines.push([], ['Marketplaces'], ['Nome', 'Plataforma', 'Comissao %', 'Tarifa fixa', 'Financeira %', 'Anuncios %', 'Outras %', 'Ativo', 'Status conexao'])
    for (const row of report.marketplaces) lines.push([row.name, row.platform, row.commission, row.fixed, row.financial, row.ads, row.others, row.active, row.connection_status])
    lines.push([], ['Clientes'], ['Nome', 'Email', 'Telefone', 'Pedidos', 'Faturamento', 'Ticket medio', 'Ultimo pedido'])
    for (const row of report.clients) lines.push([row.name, row.email, row.phone, row.orders, row.revenue, row.ticket, row.last_order])
    lines.push([], ['Metas'], ['Nome', 'Atual', 'Alvo', 'Status', 'Inicio', 'Fim'])
    for (const row of report.goals) lines.push([row.name, row.current_value, row.target_value, row.status, row.period_start, row.period_end])
    lines.push([], ['Producao'], ['Titulo', 'Produto', 'Origem', 'Quantidade', 'Prioridade', 'Status', 'Agendada', 'Iniciada', 'Concluida'])
    for (const row of report.printJobs) lines.push([row.title, row.product, row.source, row.quantity, row.priority, row.status, row.scheduled_at, row.started_at, row.completed_at])
    lines.push([], ['Conexoes de marketplace'], ['Plataforma', 'Conexao', 'Status', 'Token expira em', 'Ultima sincronizacao', 'Ultimo erro'])
    for (const row of report.integrations) lines.push([row.platform, row.connection_name, row.status, row.token_expires_at, row.last_sync_at, row.last_error])
    lines.push([], ['Simulacoes da calculadora'], ['Nome', 'Preco por kg', 'Peso', 'Duracao minutos', 'Energia ativa', 'Tarifa energia', 'Watts', 'Margem', 'Custo direto', 'Preco sugerido', 'Criada em'])
    for (const row of report.simulations) lines.push([row.name, row.price_per_kg, row.weight, row.duration_minutes, row.energy_enabled, row.energy_rate, row.watts, row.margin, row.direct_cost, row.suggested_price, row.created_at])
  }
  return `\ufeff${lines.map((line) => line.map(csvCell).join(';')).join('\r\n')}\r\n`
}

export const workbookReport = async (report, filters, section = 'complete') => {
  const workbook = new ExcelJS.Workbook(); workbook.creator = 'Filamind'; workbook.created = new Date()
  const currencyKeys = new Set(['gross', 'fee', 'shipping', 'net', 'profit', 'amount', 'price', 'cost', 'revenue', 'ticket', 'current_value', 'target_value', 'price_per_kg', 'energy_rate', 'direct_cost', 'suggested_price', 'fixed'])
  const percentKeys = new Set(['margin', 'commission', 'financial', 'ads', 'others'])
  const dateKeys = new Set(['date', 'next_due_date', 'purchase_date', 'last_order', 'period_start', 'period_end'])
  const dateTimeKeys = new Set(['created_at', 'scheduled_at', 'started_at', 'completed_at', 'token_expires_at', 'last_sync_at'])
  const asDate = (value) => { if (value instanceof Date) return value; if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return value; const date = new Date(`${value.slice(0, 10)}T${value.length > 10 ? value.slice(11) : '00:00:00'}`); return Number.isNaN(date.getTime()) ? value : date }
  const addSheet = (name, columns, rows) => {
    const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 4 }] })
    sheet.mergeCells(1, 1, 1, columns.length); sheet.getCell('A1').value = `Filamind · ${name}`; sheet.getCell('A1').font = { bold: true, size: 15, color: { argb: 'FF172033' } }
    sheet.mergeCells(2, 1, 2, columns.length); sheet.getCell('A2').value = `Período: ${filters.from} a ${filters.to} · Gerado em ${new Date().toLocaleString('pt-BR')}`; sheet.getCell('A2').font = { size: 10, color: { argb: 'FF687386' } }
    sheet.columns = columns.map(([header, key]) => ({ key, width: Math.min(38, Math.max(14, header.length + 3)) }))
    const header = sheet.getRow(4); columns.forEach(([label], index) => { const cell = header.getCell(index + 1); cell.value = label; cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1768F2' } }; cell.alignment = { vertical: 'middle' }; cell.border = { bottom: { style: 'medium', color: { argb: 'FF1155C5' } } } })
    rows.forEach((source, index) => { const row = sheet.addRow(Object.fromEntries(columns.map(([, key]) => [key, asDate(source[key])]))) ; row.eachCell((cell, column) => { const key = columns[column - 1][1]; cell.alignment = { vertical: 'top', wrapText: key === 'notes' || key === 'reason' || key === 'snapshot' || key === 'last_error' }; if (index % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF6F8FC' } }; if (currencyKeys.has(key)) cell.numFmt = 'R$ #,##0.00'; if (percentKeys.has(key)) cell.numFmt = '0.00"%"'; if (dateKeys.has(key)) cell.numFmt = 'dd/mm/yyyy'; if (dateTimeKeys.has(key)) cell.numFmt = 'dd/mm/yyyy hh:mm'; if (key === 'profit' && Number(cell.value || 0) < 0) cell.font = { color: { argb: 'FFB42318' } }; if (key === 'profit' && Number(cell.value || 0) > 0) cell.font = { color: { argb: 'FF087443' } } }) })
    sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: columns.length } }; sheet.getRow(4).height = 24
  }
  const addSalesSheet = () => addSheet('Vendas', [['Data', 'date'], ['Canal', 'channel'], ['Marketplace', 'marketplace'], ['Produto', 'product'], ['Quantidade', 'quantity'], ['Bruto', 'gross'], ['Taxas', 'fee'], ['Frete', 'shipping'], ['Liquido', 'net'], ['Lucro', 'profit']], report.orders)
  const addProductsSheet = () => addSheet('Produtos', section === 'produtos'
    ? [['Nome', 'name'], ['SKU', 'sku'], ['Pedidos', 'orders'], ['Quantidade', 'quantity'], ['Faturamento', 'revenue'], ['Lucro registrado', 'profit']]
    : [['Nome', 'name'], ['SKU', 'sku'], ['Categoria', 'category'], ['Preco', 'price'], ['Custo', 'cost'], ['Lucro', 'profit'], ['Margem', 'margin']], report.products)
  if (section === 'financeiro' || section === 'complete') {
    const summary = summaryRows(report).slice(1).map(([label, value]) => ({ Indicador: label, Valor: value }))
    addSheet('Resumo', [['Indicador', 'Indicador'], ['Valor', 'Valor']], summary)
    const summarySheet = workbook.getWorksheet('Resumo')
    summary.forEach((item, index) => { if (['Faturamento bruto', 'Receita liquida', 'Taxas', 'Frete', 'Despesas operacionais', 'Lucro liquido'].includes(item.Indicador)) summarySheet.getCell(index + 5, 2).numFmt = 'R$ #,##0.00' })
    addSalesSheet()
    addSheet('Despesas', [['Data', 'date'], ['Descricao', 'description'], ['Categoria', 'category'], ['Fornecedor', 'supplier'], ['Valor', 'amount'], ['Pagamento', 'payment'], ['Recorrencia', 'recurrence'], ['Status', 'status'], ['Proximo vencimento', 'next_due_date'], ['Observacoes', 'notes']], report.expenses)
  }
  if (section === 'produtos' || section === 'complete') {
    if (section === 'produtos') addSalesSheet()
    addProductsSheet()
  }
  if (section === 'estoque' || section === 'complete') addSheet('Estoque', [['Recurso', 'resource_name'], ['Tipo de recurso', 'resource'], ['Movimento', 'movement_type'], ['Quantidade', 'quantity'], ['Saldo anterior', 'previous_quantity'], ['Saldo resultante', 'resulting_quantity'], ['Motivo', 'reason'], ['Data', 'created_at']], report.movements)
  if (section === 'historico' || section === 'complete') addSheet('Registro de custos', [['Recurso', 'resource'], ['ID recurso', 'resource_id'], ['Origem', 'source'], ['Valores registrados', 'snapshot'], ['Data', 'created_at']], report.history.map((row) => ({ ...row, snapshot: JSON.stringify(row.snapshot || {}) })))
  if (section === 'complete') {
    addSheet('Filamentos', [['Nome', 'name'], ['Fabricante', 'maker'], ['Material', 'material'], ['Tipo', 'type'], ['Cor', 'color'], ['Peso inicial', 'initial_weight'], ['Peso restante', 'remaining_weight'], ['Estoque minimo', 'min_stock_weight'], ['Custo', 'cost'], ['Fornecedor', 'supplier'], ['Data compra', 'purchase_date'], ['Status', 'status']], report.filaments)
    addSheet('Impressoras', [['Nome', 'name'], ['Codigo', 'code'], ['Fabricante', 'maker'], ['Modelo', 'model'], ['Potencia W', 'power_w'], ['Horas', 'accumulated_hours'], ['Status', 'status'], ['Localizacao', 'location'], ['Volume', 'volume'], ['Filamento padrao', 'default_filament']], report.printers)
    addSheet('Marketplaces', [['Nome', 'name'], ['Plataforma', 'platform'], ['Comissao %', 'commission'], ['Tarifa fixa', 'fixed'], ['Financeira %', 'financial'], ['Anuncios %', 'ads'], ['Outras %', 'others'], ['Ativo', 'active'], ['Status conexao', 'connection_status']], report.marketplaces)
    addSheet('Clientes', [['Nome', 'name'], ['Email', 'email'], ['Telefone', 'phone'], ['Pedidos', 'orders'], ['Faturamento', 'revenue'], ['Ticket medio', 'ticket'], ['Ultimo pedido', 'last_order']], report.clients)
    addSheet('Metas', [['Nome', 'name'], ['Atual', 'current_value'], ['Alvo', 'target_value'], ['Status', 'status'], ['Inicio', 'period_start'], ['Fim', 'period_end']], report.goals)
    addSheet('Producao', [['Titulo', 'title'], ['Produto', 'product'], ['Origem', 'source'], ['Quantidade', 'quantity'], ['Prioridade', 'priority'], ['Status', 'status'], ['Agendada', 'scheduled_at'], ['Iniciada', 'started_at'], ['Concluida', 'completed_at']], report.printJobs)
    addSheet('Conexoes', [['Plataforma', 'platform'], ['Conexao', 'connection_name'], ['Status', 'status'], ['Token expira em', 'token_expires_at'], ['Ultima sincronizacao', 'last_sync_at'], ['Ultimo erro', 'last_error']], report.integrations)
    addSheet('Calculadora', [['Nome', 'name'], ['Preco por kg', 'price_per_kg'], ['Peso', 'weight'], ['Duracao minutos', 'duration_minutes'], ['Energia ativa', 'energy_enabled'], ['Tarifa energia', 'energy_rate'], ['Watts', 'watts'], ['Margem', 'margin'], ['Custo direto', 'direct_cost'], ['Preco sugerido', 'suggested_price'], ['Criada em', 'created_at']], report.simulations)
  }
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

export const handleFinancialReportExport = async (req, res, url) => {
  const user = await getAuthUser(req)
  if (!user) return sendJson(res, 401, { error: 'Login necessario' })
  if (!hasDatabase) return sendJson(res, 501, { error: 'Exportacao exige banco de dados.' })
  const now = new Date(); const currentYear = String(now.getFullYear())
  const filters = { from: dateValue(url.searchParams.get('from'), `${currentYear}-01-01`), to: dateValue(url.searchParams.get('to'), now.toISOString().slice(0, 10)), marketplace: String(url.searchParams.get('marketplace') || ''), product: String(url.searchParams.get('product') || ''), category: String(url.searchParams.get('category') || ''), channel: ['direct', 'marketplace'].includes(url.searchParams.get('channel')) ? url.searchParams.get('channel') : '' }
  filters.inventoryResource = ['filaments', 'products'].includes(url.searchParams.get('inventoryResource')) ? url.searchParams.get('inventoryResource') : ''
  filters.inventoryType = ['in', 'out', 'adjustment'].includes(url.searchParams.get('inventoryType')) ? url.searchParams.get('inventoryType') : ''
  filters.inventorySearch = String(url.searchParams.get('inventorySearch') || '').trim().slice(0, 80)
  filters.historyResource = ['products', 'filaments', 'printers', 'marketplaces'].includes(url.searchParams.get('historyResource')) ? url.searchParams.get('historyResource') : ''
  filters.historySearch = String(url.searchParams.get('historySearch') || '').trim().slice(0, 80)
  if (filters.from > filters.to) return sendJson(res, 400, { error: 'Periodo invalido' })
  const format = url.searchParams.get('format') === 'xlsx' ? 'xlsx' : 'csv'
  const section = ['financeiro', 'produtos', 'estoque', 'historico'].includes(url.searchParams.get('section')) ? url.searchParams.get('section') : 'financeiro'
  const report = await loadReport(user.tenantId, filters, section)
  const sectionRows = { financeiro: ['orders', 'expenses'], produtos: ['orders', 'products'], estoque: ['movements'], historico: ['history'] }[section]
  const filename = `Relatorio_${section}_${filenameDate()}.${format}`
  const recordCount = sectionRows.reduce((total, key) => total + report[key].length, 0)
  await withTenant(user.tenantId, (client) => client.query('insert into export_history (tenant_id, file_name, export_type, file_format, period_start, period_end, record_count) values ($1, $2, $3, $4, $5, $6, $7)', [user.tenantId, filename, 'financial_report', format, filters.from, filters.to, recordCount]))
  await withTenant(user.tenantId, (client) => writeAuditEvent(user.tenantId, { action: 'reports.financial_exported', actorType: 'user', actorId: user.id, entityType: 'financial_report', entityId: filename, details: { format, section, recordCount, ...filters } }, client))
  const headers = { 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' }
  if (format === 'xlsx') return sendBuffer(res, 200, await workbookReport(report, filters, section), { ...headers, 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  return sendText(res, 200, csvReport(report, filters, section), { ...headers, 'Content-Type': 'text/csv; charset=utf-8' })
}

export const handleReportSummary = async (req, res, url) => {
  const user = await getAuthUser(req)
  if (!user) return sendJson(res, 401, { error: 'Login necessario' })
  if (!hasDatabase) return sendJson(res, 501, { error: 'Relatorios agregados exigem banco de dados.' })
  const options = normalizeReportSummaryOptions(Object.fromEntries(url.searchParams.entries()))
  if (options.from > options.to) return sendJson(res, 400, { error: 'Periodo invalido' })
  return sendJson(res, 200, await getReportSummary(user.tenantId, options))
}

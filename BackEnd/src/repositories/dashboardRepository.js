import { withTenant } from '../db/pool.js'
import { decryptField } from '../security/crypto.js'

const number = (value) => Number(value || 0)
const activeStatuses = new Set(['starting', 'printing', 'paused'])
const queuedStatuses = new Set(['queued', 'awaiting_confirmation'])
const awaitingOrderStatuses = new Set(['Novo', 'Pendente', 'Aguardando', 'Aguardando confirmação', 'Aguardando confirmacao'])
const productionOrderStatuses = new Set(['Produção', 'Producao', 'Em producao', 'Impresso', 'Embalando'])
const shippingOrderStatuses = new Set(['Enviado', 'Envio'])
const completedOrderStatuses = new Set(['Entregue', 'Concluido', 'Concluído'])
const expenseColors = ['#1768f2', '#29b6c8', '#f59e0b', '#fb923c', '#c83bb7', '#7d8799']

export const normalizeDashboardPeriod = (options = {}, now = new Date()) => {
  const year = options.year ?? now.getUTCFullYear()
  const month = options.month ?? now.getUTCMonth() + 1
  if (!/^\d{1,4}$/.test(String(year)) || Number(year) < 1 || Number(year) > 9998) throw new Error('Ano do dashboard invalido. Use um ano de 1 a 9998.')
  const suppliedMonths = options.months != null
  const months = suppliedMonths ? (Array.isArray(options.months) ? options.months : String(options.months).split(',')) : [month]
  if (!months.length || months.length > 12 || months.some((value) => !/^\d{1,2}$/.test(String(value)) || Number(value) < 1 || Number(value) > 12) || new Set(months.map(Number)).size !== months.length) {
    throw new Error(suppliedMonths ? 'Meses do dashboard invalidos. Informe de 1 a 12 meses distintos entre 1 e 12.' : 'Mes do dashboard invalido. Use um mes de 1 a 12.')
  }
  const sortedMonths = months.map(Number).sort((a, b) => a - b)
  return { year: Number(year), month: sortedMonths[0], months: sortedMonths }
}

const periodBounds = ({ year }) => {
  const date = (y, m) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`
  return { yearFrom: date(year, 1), yearTo: date(year + 1, 1) }
}

export const emptyDashboardSummary = (options = {}) => ({
  period: normalizeDashboardPeriod(options),
  totals: { revenue: 0, netRevenue: 0, profit: 0, fees: 0, shipping: 0, manualExpenses: 0, recipeCost: 0, expenseTotal: 0, orderCount: 0, ticket: 0, margin: 0 },
  monthlyRevenue: Array(12).fill(0),
  monthlyExpenses: Array(12).fill(0),
  monthlyOrders: Array(12).fill(0),
  monthlyExpenseTotal: Array(12).fill(0), monthlyProfit: Array(12).fill(0),
  monthlyOrderCount: Array(12).fill(0), monthlyTicket: Array(12).fill(0),
  expenseSegments: [],
  productPerformance: [],
  goals: [],
  jobCounts: { active: 0, queued: 0, occupiedPrinters: 0 },
  printerCount: 0,
  queuePrinters: [],
  maintenancePrinters: [],
  offlinePrinters: [],
  overdueOrders: [],
  integrationErrors: [],
  onboarding: { companyConfigured: false, productCount: 0, printerMode: '' },
  orderStages: { awaiting: 0, production: 0, shipping: 0, completed: 0 },
  lowStockItems: [],
  pendingOrders: []
})

const calendarDate = (value) => {
  const raw = String(value || '')
  const local = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  const iso = local ? `${local[3]}-${local[2]}-${local[1]}` : raw
  const date = iso.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return ''
  const midnight = new Date(`${date}T00:00:00Z`)
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return ''
  if (iso.length === 10) return date
  const timestamp = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`)
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString().slice(0, 10) : ''
}

export const buildDashboardSummary = (data = {}, options = {}) => {
  const summary = emptyDashboardSummary(options)
  const bounds = periodBounds(summary.period)
  const selectedDate = (date) => date >= bounds.yearFrom && date < bounds.yearTo && summary.period.months.includes(Number(date.slice(5, 7)))
  const products = Array.isArray(data.products) ? data.products : []
  const orders = Array.isArray(data.orders) ? data.orders : []
  const expenses = Array.isArray(data.expenses) ? data.expenses : []
  const filaments = Array.isArray(data.filaments) ? data.filaments : []
  const printers = Array.isArray(data.printers) ? data.printers : []
  const printJobs = Array.isArray(data.printJobs) ? data.printJobs : []
  const goals = Array.isArray(data.goals) ? data.goals : []
  const productsById = new Map()
  const productsByName = new Map()
  for (const product of products) {
    if (product.id && !productsById.has(String(product.id))) productsById.set(String(product.id), product)
    if (!productsByName.has(product.name)) productsByName.set(product.name, product)
  }

  const performance = new Map()
  for (const order of orders) {
    const status = String(order.status || '')
    const soldAt = calendarDate(order.date)
    if (status !== 'Cancelado' && soldAt >= bounds.yearFrom && soldAt < bounds.yearTo) {
      const month = Number(soldAt.slice(5, 7)) - 1
      summary.monthlyRevenue[month] += number(order.gross)
      summary.monthlyOrders[month] += number(order.qty) || 1
      const product = productsById.get(String(order.productId || '')) || productsByName.get(order.product)
      summary.monthlyExpenseTotal[month] += number(order.fee) + number(order.shipping) + number(product?.cost) * number(order.qty)
      summary.monthlyProfit[month] += number(order.profit)
      summary.monthlyOrderCount[month] += 1
    }
    if (status !== 'Cancelado' && selectedDate(soldAt)) {
      const quantity = number(order.qty)
      summary.totals.revenue += number(order.gross)
      summary.totals.netRevenue += number(order.net)
      summary.totals.profit += number(order.profit)
      summary.totals.fees += number(order.fee)
      summary.totals.shipping += number(order.shipping)
      summary.totals.orderCount += 1
      const product = productsById.get(String(order.productId || '')) || productsByName.get(order.product)
      summary.totals.recipeCost += number(product?.cost) * quantity
      const current = performance.get(order.product) || { sales: 0, profit: 0 }
      current.sales += quantity
      current.profit += number(order.profit)
      performance.set(order.product, current)
    }
    if (awaitingOrderStatuses.has(status)) summary.orderStages.awaiting += 1
    if (productionOrderStatuses.has(status)) summary.orderStages.production += 1
    if (shippingOrderStatuses.has(status)) summary.orderStages.shipping += 1
    if (completedOrderStatuses.has(status)) summary.orderStages.completed += 1
  }
  summary.totals.ticket = summary.totals.orderCount ? summary.totals.revenue / summary.totals.orderCount : 0
  summary.totals.margin = summary.totals.revenue ? summary.totals.profit / summary.totals.revenue * 100 : 0

  const categoryTotals = new Map()
  for (const expense of expenses) {
    const value = number(expense.value)
    const spentAt = calendarDate(expense.date)
    if (spentAt >= bounds.yearFrom && spentAt < bounds.yearTo) {
      const month = Number(spentAt.slice(5, 7)) - 1
      summary.monthlyExpenses[month] += value
      summary.monthlyExpenseTotal[month] += value
    }
    if (!selectedDate(spentAt)) continue
    summary.totals.manualExpenses += value
    categoryTotals.set(expense.category, (categoryTotals.get(expense.category) || 0) + value)
  }
  summary.totals.expenseTotal = summary.totals.manualExpenses + summary.totals.fees + summary.totals.shipping + summary.totals.recipeCost
  summary.monthlyTicket = summary.monthlyRevenue.map((value, index) => summary.monthlyOrderCount[index] ? value / summary.monthlyOrderCount[index] : 0)
  summary.expenseSegments = [...categoryTotals.entries()].sort((a, b) => b[1] - a[1]).map(([label, value], index) => ({
    label,
    value: summary.totals.manualExpenses ? Number((value / summary.totals.manualExpenses * 100).toFixed(1)) : 0,
    color: expenseColors[index % expenseColors.length]
  }))
  summary.productPerformance = products.map((product) => {
    const item = performance.get(product.name) || { sales: 0, profit: 0 }
    return { id: String(product.id || ''), name: product.name, sku: product.sku, thumb: product.thumb, margin: number(product.margin), sales: item.sales, orderProfit: item.profit }
  }).sort((a, b) => b.orderProfit - a.orderProfit)
  summary.goals = goals
  const settings = data.settings && typeof data.settings === 'object' ? data.settings : null
  const preferences = settings?.preferences && typeof settings.preferences === 'object' ? settings.preferences : {}
  summary.onboarding = {
    companyConfigured: Boolean(settings && String(settings.name || '').trim() && String(settings.email || '').trim()),
    productCount: products.length,
    printerMode: ['manual', 'agent'].includes(String(preferences.onboardingPrinterMode || '')) ? String(preferences.onboardingPrinterMode) : ''
  }

  const activeJobs = printJobs.filter((job) => activeStatuses.has(String(job.status || '')))
  const queuedJobs = printJobs.filter((job) => queuedStatuses.has(String(job.status || '')))
  summary.jobCounts.active = activeJobs.length
  summary.jobCounts.queued = queuedJobs.length
  summary.jobCounts.occupiedPrinters = new Set(activeJobs.map((job) => String(job.printerId || '')).filter(Boolean)).size
  summary.printerCount = printers.length
  const activeByPrinter = new Map()
  const queuedByPrinter = new Map()
  for (const job of activeJobs) {
    const printerId = String(job.printerId || '')
    if (!activeByPrinter.has(printerId)) activeByPrinter.set(printerId, job)
  }
  for (const job of queuedJobs) {
    const printerId = String(job.printerId || '')
    queuedByPrinter.set(printerId, (queuedByPrinter.get(printerId) || 0) + 1)
  }
  summary.queuePrinters = printers.map((printer) => {
    const printerId = String(printer.id || '')
    const activeJob = activeByPrinter.get(printerId) || null
    const rawProgress = activeJob?.agentLastStatus?.progress
    const progress = rawProgress == null || rawProgress === '' ? null : Number(rawProgress)
    return { id: printerId, name: printer.name, code: printer.code, status: printer.status || '', agentStatus: printer.agentPrinterStatus || '', activeJob, queued: queuedByPrinter.get(printerId) || 0, progress: progress !== null && Number.isFinite(progress) ? progress : null }
  }).sort((a, b) => Number(Boolean(b.activeJob)) - Number(Boolean(a.activeJob)) || b.queued - a.queued).slice(0, 5)
  summary.maintenancePrinters = printers.filter((printer) => /manuten[cç]/i.test(String(printer.status || ''))).map((printer) => ({ name: printer.name }))
  summary.offlinePrinters = printers.filter((printer) => /offline|desconect/i.test(`${printer.status || ''} ${printer.agentPrinterStatus || ''}`)).map((printer) => ({ name: printer.name }))
  const now = Date.now()
  const orderTimestamp = (value) => {
    const raw = String(value || '')
    const parts = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
    const parsed = parts ? new Date(`${parts[3]}-${parts[2]}-${parts[1]}T12:00:00`).getTime() : new Date(raw).getTime()
    return Number.isFinite(parsed) ? parsed : now
  }
  summary.overdueOrders = orders.filter((order) => !['Cancelado', ...completedOrderStatuses].includes(String(order.status || '')) && now - orderTimestamp(order.date) > 7 * 86400000).slice(0, 3).map((order) => ({ id: order.id }))
  summary.integrationErrors = (Array.isArray(data.marketplaceIntegrations) ? data.marketplaceIntegrations : []).filter((integration) => integration.status === 'error' || integration.lastError).slice(0, 3).map((integration) => ({ name: integration.connectionName || integration.platform || 'Marketplace' }))
  summary.lowStockItems = filaments.filter((filament) => number(filament.remaining) <= (filament.minStock == null ? 300 : number(filament.minStock))).map((filament) => ({ id: String(filament.id || ''), name: filament.name, remaining: number(filament.remaining), minStock: filament.minStock == null ? 300 : number(filament.minStock) }))
  const jobOrderIds = new Set(printJobs.flatMap((job) => [String(job.orderId || ''), job.trackedSaleId ? `marketplace:${job.trackedSaleId}` : '']))
  summary.pendingOrders = orders.filter((order) => productionOrderStatuses.has(String(order.status || '')) && !jobOrderIds.has(String(order.dbId || order.id || ''))).slice(0, 3).map((order) => ({ id: order.id }))
  return summary
}

const analyticsSql = `
  with product_catalog as (
    select id, name, sku, thumb, margin, cost, created_at from products where tenant_id = $1
  ), product_by_name as (
    select distinct on (name) name, cost from product_catalog order by name, created_at desc
  ), sales as (
    select o.id as resource_id, false as marketplace_order, o.id as direct_order_id, null::bigint as tracked_sale_id, o.external_id,
      o.product_id, o.product_name, o.quantity, o.gross, o.fee, o.shipping, o.net, o.profit, o.status,
      o.order_date::timestamp as sold_at,
      coalesce(product_by_id.cost, product_by_name.cost, 0) * o.quantity as recipe_cost
    from orders o
    left join product_catalog product_by_id on product_by_id.id = o.product_id
    left join product_by_name on product_by_name.name = o.product_name
    where o.tenant_id = $1
    union all
    select s.id, true, null::bigint, s.id, s.external_order_id, null::bigint, s.product_name, s.quantity,
      s.gross, s.marketplace_fee, s.shipping, s.net, s.profit, s.status, s.sold_at at time zone 'UTC',
      coalesce(product_by_name.cost, 0) * s.quantity
    from tracked_sales s
    left join product_by_name on product_by_name.name = s.product_name
    where s.tenant_id = $1
  ), expense_data as (
    select category, amount, expense_date from expenses where tenant_id = $1
  ), month_sales as (
    select * from sales where sold_at >= $2::date and sold_at < $3::date and extract(month from sold_at)::int = any($4::int[])
  ), month_expenses as (
    select * from expense_data where expense_date >= $2::date and expense_date < $3::date and extract(month from expense_date)::int = any($4::int[])
  ), product_sales as (
    select product_name, sum(quantity) as sales, sum(profit) as profit from month_sales
    where status <> 'Cancelado' group by product_name
  ), goal_metrics as (
    select g.id, sum(s.gross) as revenue, sum(s.profit) as profit, count(s.sold_at)::int as orders, avg(s.gross) as ticket
    from goals g left join sales s on s.status <> 'Cancelado' and g.period_start is not null and g.period_end is not null
      and s.sold_at >= g.period_start and s.sold_at < (g.period_end + interval '1 day')
    where g.tenant_id = $1 group by g.id
  )
  select
    (select jsonb_build_object(
      'revenue', coalesce(sum(gross) filter (where status <> 'Cancelado'), 0),
      'netRevenue', coalesce(sum(net) filter (where status <> 'Cancelado'), 0),
      'profit', coalesce(sum(profit) filter (where status <> 'Cancelado'), 0),
      'fees', coalesce(sum(fee) filter (where status <> 'Cancelado'), 0),
      'shipping', coalesce(sum(shipping) filter (where status <> 'Cancelado'), 0),
      'recipeCost', coalesce(sum(recipe_cost) filter (where status <> 'Cancelado'), 0),
      'orderCount', count(*) filter (where status <> 'Cancelado')
    ) from month_sales) as sales_totals,
    (select coalesce(sum(amount), 0) from month_expenses) as manual_expenses,
    (select coalesce(jsonb_agg(jsonb_build_object('month', month, 'revenue', revenue, 'orders', orders, 'count', count, 'profit', profit, 'costs', costs) order by month), '[]'::jsonb)
      from (select extract(month from sold_at)::int as month, sum(gross) as revenue, sum(case when quantity = 0 then 1 else quantity end) as orders,
          count(*) as count, sum(profit) as profit, coalesce(sum(fee), 0) + coalesce(sum(shipping), 0) + coalesce(sum(recipe_cost), 0) as costs
        from sales where status <> 'Cancelado' and sold_at >= $2::date and sold_at < $3::date group by extract(month from sold_at)) monthly) as monthly_sales,
    (select coalesce(jsonb_agg(jsonb_build_object('month', month, 'value', value) order by month), '[]'::jsonb)
      from (select extract(month from expense_date)::int as month, sum(amount) as value from expense_data
        where expense_date >= $2::date and expense_date < $3::date group by extract(month from expense_date)) monthly) as monthly_expenses,
    (select coalesce(jsonb_agg(jsonb_build_object('label', category, 'total', total) order by total desc), '[]'::jsonb)
      from (select category, sum(amount) as total from month_expenses group by category) categories) as expense_categories,
    (select coalesce(jsonb_agg(jsonb_build_object('id', pc.id, 'name', pc.name, 'sku', pc.sku, 'thumb', pc.thumb,
      'margin', pc.margin, 'sales', coalesce(ps.sales, 0), 'orderProfit', coalesce(ps.profit, 0))
      order by coalesce(ps.profit, 0) desc, pc.created_at desc), '[]'::jsonb)
      from product_catalog pc left join product_sales ps on ps.product_name = pc.name) as product_performance,
    (select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'goalType', g.goal_type,
      'current', case when g.goal_type = 'revenue' then coalesce(gm.revenue, 0) when g.goal_type = 'profit' then coalesce(gm.profit, 0)
        when g.goal_type = 'orders' then coalesce(gm.orders, 0) when g.goal_type = 'average_ticket' then coalesce(gm.ticket, 0) else g.current_value end,
      'target', g.target_value, 'color', g.color, 'icon', g.icon, 'periodStart', to_char(g.period_start, 'YYYY-MM-DD'),
      'periodEnd', to_char(g.period_end, 'YYYY-MM-DD'), 'status', g.status) order by g.created_at asc), '[]'::jsonb)
      from goals g left join goal_metrics gm on gm.id = g.id where g.tenant_id = $1) as goals,
    (select coalesce(jsonb_object_agg(status, count), '{}'::jsonb) from
      (select coalesce(status, '') as status, count(*)::int as count from sales group by status) stages) as stage_counts,
    (select coalesce(jsonb_agg(jsonb_build_object('id', external_id) order by sold_at desc, resource_id desc), '[]'::jsonb) from
      (select s.external_id, s.sold_at, s.resource_id from sales s where s.status in ('Produção', 'Producao', 'Em producao', 'Impresso', 'Embalando')
        and not exists (select 1 from print_jobs j where j.tenant_id = $1
          and ((s.marketplace_order = false and j.order_id = s.direct_order_id) or (s.marketplace_order = true and j.tracked_sale_id = s.tracked_sale_id)))
        order by s.sold_at desc, s.resource_id desc limit 3) pending) as pending_orders,
    (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'remaining', remaining_weight, 'minStock', min_stock_weight) order by created_at desc), '[]'::jsonb)
      from filaments where tenant_id = $1 and remaining_weight <= min_stock_weight) as low_stock_items
    ,(select count(*)::int from product_catalog) as product_count
    ,(select jsonb_build_object(
        'companyConfigured', length(settings.name) > 0 and length(settings.email) > 0,
        'printerMode', coalesce(settings.preferences->>'onboardingPrinterMode', '')
      ) from company_settings settings where settings.tenant_id = $1) as onboarding
    ,(select coalesce(jsonb_agg(jsonb_build_object('id', external_id) order by sold_at asc), '[]'::jsonb) from
      (select external_id, sold_at from sales where status not in ('Cancelado', 'Entregue', 'Concluido', 'Concluído')
        and sold_at < (now() at time zone 'UTC') - interval '7 days' order by sold_at asc limit 3) delayed) as overdue_orders
    ,(select coalesce(jsonb_agg(jsonb_build_object('name', case when connection_name <> '' then connection_name else platform end) order by updated_at desc), '[]'::jsonb)
      from marketplace_integrations where tenant_id = $1 and (status = 'error' or last_error <> '')) as integration_errors
`

const operationalSql = `
  with job_counts as (
    select count(*) filter (where status in ('starting', 'printing', 'paused'))::int as active,
      count(*) filter (where status in ('queued', 'awaiting_confirmation'))::int as queued,
      count(distinct printer_id) filter (where status in ('starting', 'printing', 'paused') and printer_id is not null)::int as occupied_printers
    from print_jobs where tenant_id = $1
  ), printer_rows as (
    select p.id, p.name, p.code, p.status, p.created_at, agent_printer.status as agent_status,
      active.title as active_title, active.product_name, active.agent_last_status,
      coalesce(queue.queued, 0)::int as queued
    from printers p
    left join agent_printers agent_printer on agent_printer.id = p.agent_printer_id and agent_printer.tenant_id = p.tenant_id
    left join lateral (
      select j.title, coalesce(product.name, j.title) as product_name, agent_printer.last_status as agent_last_status
      from print_jobs j
      left join products product on product.id = j.product_id and product.tenant_id = j.tenant_id
      left join agent_printers agent_printer on agent_printer.id = j.agent_printer_id and agent_printer.tenant_id = j.tenant_id
      where j.tenant_id = $1 and j.printer_id = p.id and j.status in ('starting', 'printing', 'paused')
      order by case j.status when 'printing' then 0 when 'paused' then 1 else 7 end, j.priority desc, j.created_at asc
      limit 1
    ) active on true
    left join lateral (
      select count(*)::int as queued from print_jobs j
      where j.tenant_id = $1 and j.printer_id = p.id and j.status in ('queued', 'awaiting_confirmation')
    ) queue on true
    where p.tenant_id = $1
  ), queue_rows as (
    select * from printer_rows order by (active_title is not null) desc, queued desc, created_at desc limit 5
  )
  select jsonb_build_object('active', job_counts.active, 'queued', job_counts.queued, 'occupiedPrinters', job_counts.occupied_printers) as job_counts,
    (select count(*)::int from printer_rows) as printer_count,
    (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'code', code, 'status', status, 'agentStatus', agent_status, 'queued', queued,
      'activeJob', case when active_title is null then null else jsonb_build_object('title', active_title, 'productName', product_name, 'agentLastStatus', coalesce(agent_last_status, '{}'::jsonb)) end)
      order by (active_title is not null) desc, queued desc, created_at desc), '[]'::jsonb) from queue_rows) as queue_printers,
    (select coalesce(jsonb_agg(jsonb_build_object('name', name) order by created_at desc), '[]'::jsonb)
      from printer_rows where lower(status) like '%manutenc%' or lower(status) like '%manutenç%') as maintenance_printers
    ,(select coalesce(jsonb_agg(jsonb_build_object('name', name) order by created_at desc), '[]'::jsonb)
      from printer_rows where lower(status) in ('offline', 'desconectada', 'desconectado') or lower(coalesce(agent_status, '')) = 'offline') as offline_printers
  from job_counts
`

const mapDatabaseSummary = (analytics, operational, period) => {
  const summary = emptyDashboardSummary(period)
  const sales = analytics.sales_totals || {}
  summary.totals = {
    revenue: number(sales.revenue), netRevenue: number(sales.netRevenue), profit: number(sales.profit), fees: number(sales.fees),
    shipping: number(sales.shipping), manualExpenses: number(analytics.manual_expenses), recipeCost: number(sales.recipeCost),
    expenseTotal: 0, orderCount: Number(sales.orderCount || 0), ticket: 0, margin: 0
  }
  summary.totals.expenseTotal = summary.totals.manualExpenses + summary.totals.fees + summary.totals.shipping + summary.totals.recipeCost
  summary.totals.ticket = summary.totals.orderCount ? summary.totals.revenue / summary.totals.orderCount : 0
  summary.totals.margin = summary.totals.revenue ? summary.totals.profit / summary.totals.revenue * 100 : 0
  for (const item of analytics.monthly_sales || []) {
    const index = Number(item.month) - 1
    if (index >= 0 && index < 12) {
      summary.monthlyRevenue[index] = number(item.revenue); summary.monthlyOrders[index] = number(item.orders)
      summary.monthlyOrderCount[index] = number(item.count); summary.monthlyProfit[index] = number(item.profit)
      summary.monthlyExpenseTotal[index] = number(item.costs)
      summary.monthlyTicket[index] = summary.monthlyOrderCount[index] ? summary.monthlyRevenue[index] / summary.monthlyOrderCount[index] : 0
    }
  }
  for (const item of analytics.monthly_expenses || []) {
    const index = Number(item.month) - 1
    if (index >= 0 && index < 12) { summary.monthlyExpenses[index] = number(item.value); summary.monthlyExpenseTotal[index] += number(item.value) }
  }
  const categoryTotal = (analytics.expense_categories || []).reduce((total, item) => total + number(item.total), 0)
  summary.expenseSegments = (analytics.expense_categories || []).map((item, index) => ({ label: item.label, value: categoryTotal ? Number((number(item.total) / categoryTotal * 100).toFixed(1)) : 0, color: expenseColors[index % expenseColors.length] }))
  summary.productPerformance = (analytics.product_performance || []).map((item) => ({ ...item, id: String(item.id), margin: number(item.margin), sales: number(item.sales), orderProfit: number(item.orderProfit) }))
  summary.goals = (analytics.goals || []).map((goal) => ({ ...goal, id: String(goal.id), current: number(goal.current), target: number(goal.target) }))
  const stages = analytics.stage_counts || {}
  summary.orderStages = {
    awaiting: Number(stages.Novo || 0) + Number(stages.Pendente || 0) + Number(stages.Aguardando || 0) + Number(stages['Aguardando confirmação'] || 0) + Number(stages['Aguardando confirmacao'] || 0),
    production: Number(stages['Produção'] || 0) + Number(stages.Producao || 0) + Number(stages['Em producao'] || 0) + Number(stages.Impresso || 0) + Number(stages.Embalando || 0),
    shipping: Number(stages.Enviado || 0) + Number(stages.Envio || 0),
    completed: Number(stages.Entregue || 0) + Number(stages.Concluido || 0) + Number(stages['Concluído'] || 0)
  }
  summary.pendingOrders = (analytics.pending_orders || []).map((order) => ({ id: decryptField(order.id) }))
  summary.lowStockItems = (analytics.low_stock_items || []).map((item) => ({ id: String(item.id), name: item.name, remaining: number(item.remaining), minStock: number(item.minStock) }))
  summary.jobCounts = { active: Number(operational.job_counts?.active || 0), queued: Number(operational.job_counts?.queued || 0), occupiedPrinters: Number(operational.job_counts?.occupiedPrinters || 0) }
  summary.printerCount = Number(operational.printer_count || 0)
  summary.queuePrinters = (operational.queue_printers || []).map((printer) => {
    const raw = printer.activeJob?.agentLastStatus?.progress
    const progress = raw == null || raw === '' ? null : Number(raw)
    return { ...printer, id: String(printer.id), progress: progress !== null && Number.isFinite(progress) ? progress : null }
  })
  summary.maintenancePrinters = operational.maintenance_printers || []
  summary.offlinePrinters = operational.offline_printers || []
  summary.overdueOrders = (analytics.overdue_orders || []).map((order) => ({ id: decryptField(order.id) }))
  summary.integrationErrors = analytics.integration_errors || []
  summary.onboarding = {
    companyConfigured: analytics.onboarding?.companyConfigured === true,
    productCount: Number(analytics.product_count || 0),
    printerMode: ['manual', 'agent'].includes(String(analytics.onboarding?.printerMode || '')) ? String(analytics.onboarding.printerMode) : ''
  }
  return summary
}

export const loadDashboardSummaryWithClient = async (client, tenantId, options = {}) => {
  const period = normalizeDashboardPeriod(options)
  const bounds = periodBounds(period)
  const analyticsResult = await client.query(analyticsSql, [tenantId, bounds.yearFrom, bounds.yearTo, period.months])
  const operationalResult = await client.query(operationalSql, [tenantId])
  return mapDatabaseSummary(analyticsResult.rows[0] || {}, operationalResult.rows[0] || {}, period)
}

export const getDashboardSummary = (tenantId, options = {}) => withTenant(tenantId, (client) => loadDashboardSummaryWithClient(client, tenantId, options))

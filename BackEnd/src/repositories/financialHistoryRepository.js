import { withTenant } from '../db/pool.js'

const financialFields = {
  products: ['price', 'packaging_cost', 'additional_materials_cost', 'labor_cost', 'energy_enabled', 'marketplace_fee', 'desired_margin', 'cost', 'profit', 'margin', 'cost_breakdown'],
  filaments: ['cost', 'initial_weight', 'remaining_weight', 'purchase_date'],
  printers: ['power_w', 'accumulated_hours'],
  marketplaces: ['commission', 'fixed', 'financial', 'ads', 'others']
}

const comparable = (value) => JSON.stringify(value ?? null)

export const buildFinancialSnapshot = (resource, row = {}) => {
  const fields = financialFields[resource]
  if (!fields) return null
  return Object.fromEntries(fields.map((field) => [field, row[field] ?? null]))
}

export const recordFinancialSnapshot = async (client, tenantId, resource, resourceId, row, source = 'resource') => {
  const snapshot = buildFinancialSnapshot(resource, row)
  if (!snapshot || !resourceId) return

  const previous = await client.query(
    `select snapshot
       from financial_history
      where tenant_id = $1 and resource = $2 and resource_id = $3
      order by created_at desc, id desc
      limit 1`,
    [tenantId, resource, String(resourceId)]
  )

  if (previous.rows[0] && comparable(previous.rows[0].snapshot) === comparable(snapshot)) return

  await client.query(
    `insert into financial_history (tenant_id, resource, resource_id, snapshot, source)
     values ($1, $2, $3, $4::jsonb, $5)`,
    [tenantId, resource, String(resourceId), JSON.stringify(snapshot), source]
  )
}

export const listFinancialHistoryWithClient = async (client, tenantId, resource, resourceId, options = {}) => {
  const params = [tenantId]
  const filters = ['h.tenant_id = $1']
  if (resource) {
    params.push(resource)
    filters.push(`h.resource = $${params.length}`)
  }
  if (resourceId) {
    params.push(String(resourceId))
    filters.push(`h.resource_id = $${params.length}`)
  }
  if (options.from) {
    params.push(String(options.from))
    filters.push(`h.created_at >= $${params.length}::date`)
  }
  if (options.to) {
    params.push(String(options.to))
    filters.push(`h.created_at < ($${params.length}::date + interval '1 day')`)
  }
  const search = String(options.search || '').trim().slice(0, 80)
  if (search) { params.push(`%${search}%`); filters.push(`(coalesce(p.name, f.name, pr.name, m.name, '') ilike $${params.length} or h.resource_id ilike $${params.length})`) }
  const joins = `from financial_history h
    left join products p on h.resource = 'products' and p.id::text = h.resource_id and p.tenant_id = h.tenant_id
    left join filaments f on h.resource = 'filaments' and f.id::text = h.resource_id and f.tenant_id = h.tenant_id
    left join printers pr on h.resource = 'printers' and pr.id::text = h.resource_id and pr.tenant_id = h.tenant_id
    left join marketplaces m on h.resource = 'marketplaces' and m.id::text = h.resource_id and m.tenant_id = h.tenant_id`
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 100))
  const offset = Math.max(0, Number(options.offset) || 0)
  const dataParams = [...params, limit, offset]

  const [result, count] = await Promise.all([
    client.query(
    `select h.id, h.resource, h.resource_id, h.snapshot, h.source, h.created_at,
       coalesce(p.name, f.name, pr.name, m.name, '') as resource_name,
       (select previous.snapshot from financial_history previous where previous.tenant_id = h.tenant_id and previous.resource = h.resource and previous.resource_id = h.resource_id and (previous.created_at, previous.id) < (h.created_at, h.id) order by previous.created_at desc, previous.id desc limit 1) as previous_snapshot
       ${joins}
      where ${filters.join(' and ')}
      order by h.created_at desc, h.id desc
      limit $${dataParams.length - 1} offset $${dataParams.length}`,
    dataParams
    ),
    client.query(`select count(*)::int as total ${joins} where ${filters.join(' and ')}`, params)
  ])
  return {
    items: result.rows.map((row) => ({
    id: String(row.id),
    resource: row.resource,
    resourceId: row.resource_id,
    resourceName: row.resource_name || '', previousSnapshot: row.previous_snapshot ?? null,
    snapshot: row.snapshot || {},
    source: row.source,
    createdAt: row.created_at
    })),
    total: Number(count.rows[0]?.total || 0), limit, offset
  }
}

export const listFinancialHistory = (tenantId, resource, resourceId, options = {}) => withTenant(tenantId, (client) => listFinancialHistoryWithClient(client, tenantId, resource, resourceId, options))

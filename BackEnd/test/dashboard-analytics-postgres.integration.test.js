import { test } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { loadDashboardSummaryWithClient } from '../src/repositories/dashboardRepository.js'

const port = Number(process.env.FILA_DASHBOARD_TEST_PORT || 0)

test('consulta analitica calcula series por empresa e exclui cancelados', { skip: !port && 'Defina FILA_DASHBOARD_TEST_PORT para uma instancia local descartavel.' }, async () => {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Porta de teste invalida.')
  const client = new pg.Client({ host: '127.0.0.1', port, database: 'postgres', user: 'dashboard_test', connectionTimeoutMillis: 3000 })
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`
      create temp table products (id bigint, tenant_id text, name text, sku text, thumb text, margin numeric, cost numeric, created_at timestamptz);
      create temp table orders (id bigint, tenant_id text, external_id text, product_id bigint, product_name text, quantity int, gross numeric, fee numeric, shipping numeric, net numeric, profit numeric, status text, order_date date);
      create temp table tracked_sales (id bigint, tenant_id text, external_order_id text, product_name text, quantity int, gross numeric, marketplace_fee numeric, shipping numeric, net numeric, profit numeric, status text, sold_at timestamptz);
      create temp table expenses (tenant_id text, category text, amount numeric, expense_date date);
      create temp table goals (id bigint, tenant_id text, name text, goal_type text, current_value numeric, target_value numeric, color text, icon text, period_start date, period_end date, status text, created_at timestamptz);
      create temp table print_jobs (tenant_id text, order_id bigint, tracked_sale_id bigint);
      create temp table filaments (id bigint, tenant_id text, name text, remaining_weight numeric, min_stock_weight numeric, created_at timestamptz);
      create temp table company_settings (tenant_id text, name text, email text, preferences jsonb);
      create temp table marketplace_integrations (tenant_id text, connection_name text, platform text, status text, last_error text, updated_at timestamptz);
      insert into products values (1, 'a', 'Peca', 'P', 'box', 30, 10, now()), (2, 'b', 'Peca', 'P', 'box', 30, 500, now());
      insert into orders values (1, 'a', 'A', 1, 'Peca', 2, 100, 5, 7, 88, 30, 'Novo', '2026-01-15'), (2, 'a', 'C', 1, 'Peca', 9, 900, 50, 20, 800, 300, 'Cancelado', '2026-01-20'), (3, 'b', 'B', 2, 'Peca', 1, 5000, 0, 0, 5000, 5000, 'Novo', '2026-01-15');
      insert into tracked_sales values (1, 'a', 'M', 'Peca', 3, 60, 2, 3, 55, 15, 'Novo', '2026-01-25T12:00:00Z'), (2, 'a', 'N', 'Peca', 1, 80, 1, 2, 77, 20, 'Novo', '2026-12-01T12:00:00Z');
      insert into expenses values ('a', 'Energia', 20, '2026-01-03'), ('a', 'Energia', 9, '2026-12-03'), ('b', 'Outro', 999, '2026-01-03');
    `)
    let calls = 0
    const scopedClient = { query: (sql, params) => ++calls === 1 ? client.query(sql, params) : Promise.resolve({ rows: [{}] }) }
    const summary = await loadDashboardSummaryWithClient(scopedClient, 'a', { year: 2026, month: 1 })
    assert.equal(summary.totals.revenue, 160)
    assert.equal(summary.totals.expenseTotal, 87)
    assert.equal(summary.monthlyExpenseTotal[0], 87)
    assert.equal(summary.monthlyProfit[0], 45)
    assert.equal(summary.monthlyOrderCount[0], 2)
    assert.equal(summary.monthlyTicket[0], 80)
    assert.equal(summary.monthlyRevenue[11], 80)
    assert.equal(summary.monthlyExpenseTotal[11], 22)
    assert.equal(summary.monthlyOrderCount[11], 1)
  } finally {
    await client.query('rollback')
    await client.end()
  }
})

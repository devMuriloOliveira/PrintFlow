import { test } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { loadReportWithClient } from '../src/routes/reports.js'
import { listFinancialHistoryWithClient } from '../src/repositories/financialHistoryRepository.js'

const port = Number(process.env.FILA_REPORTS_TEST_PORT || 0)
test('filtros e comparação de histórico funcionam em PostgreSQL isolado', { skip: !port && 'Defina FILA_REPORTS_TEST_PORT para uma instância local descartável.' }, async () => {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Porta inválida.')
  const client = new pg.Client({ host: '127.0.0.1', port, user: 'reports_test', database: 'postgres', connectionTimeoutMillis: 3000 })
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`
      create temp table products (id bigint, tenant_id text, name text);
      create temp table filaments (id bigint, tenant_id text, name text);
      create temp table printers (id bigint, tenant_id text, name text);
      create temp table marketplaces (id bigint, tenant_id text, name text);
      create temp table financial_history (id bigint, tenant_id text, resource text, resource_id text, snapshot jsonb, source text, created_at timestamptz);
      create temp table inventory_movements (id bigint, tenant_id text, resource text, resource_id bigint, movement_type text, quantity numeric, previous_quantity numeric, resulting_quantity numeric, reason text, created_at timestamptz);
      insert into products values (1,'a','Vaso'), (2,'b','Vaso outro');
      insert into filaments values (1,'a','PLA preto');
      insert into financial_history values (1,'a','products','1','{"cost":10}','create','2025-12-01'), (2,'a','products','1','{"cost":15}','update','2026-01-02'), (3,'b','products','2','{"cost":99}','update','2026-01-02');
      insert into inventory_movements values (1,'a','filaments',1,'out',20,100,80,'Producao','2026-01-03'), (2,'a','filaments',1,'in',50,80,130,'Compra','2026-01-04'), (3,'b','filaments',1,'out',1,2,1,'Producao','2026-01-04');
    `)
    const filters = { from: '2026-01-01', to: '2026-01-31', historyResource: 'products', historySearch: 'Vaso', inventoryResource: 'filaments', inventoryType: 'out', inventorySearch: 'PLA' }
    const history = await listFinancialHistoryWithClient(client, 'a', 'products', '', { ...filters, search: 'Vaso' })
    assert.equal(history.total, 1)
    assert.equal(history.items[0].resourceName, 'Vaso')
    assert.equal(history.items[0].previousSnapshot.cost, 10)
    const exportedHistory = await loadReportWithClient(client, 'a', filters, 'historico')
    assert.equal(exportedHistory.history.length, 1)
    assert.equal(exportedHistory.history[0].snapshot.cost, 15)
    const inventory = await loadReportWithClient(client, 'a', filters, 'estoque')
    assert.equal(inventory.movements.length, 1)
    assert.equal(inventory.movements[0].movement_type, 'out')
  } finally { await client.query('rollback'); await client.end() }
})

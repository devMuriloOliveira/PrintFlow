import { test } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { loadDashboardSummaryWithClient } from '../src/repositories/dashboardRepository.js'

const port = Number(process.env.FILA_DASHBOARD_TEST_PORT || 0)

test('consulta operacional PostgreSQL separa empresas e preserva estado e progresso ausente', { skip: !port && 'Defina FILA_DASHBOARD_TEST_PORT para uma instância local descartável.' }, async () => {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Porta de teste inválida.')
  const client = new pg.Client({ host: '127.0.0.1', port, database: 'postgres', user: 'dashboard_test', connectionTimeoutMillis: 3000 })
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`
      create temp table printers (id bigint, tenant_id text, name text, code text, status text, created_at timestamptz, agent_printer_id bigint);
      create temp table agent_printers (id bigint, tenant_id text, status text, last_status jsonb);
      create temp table products (id bigint, tenant_id text, name text);
      create temp table print_jobs (tenant_id text, printer_id bigint, agent_printer_id bigint, product_id bigint, title text, status text, priority int, created_at timestamptz);
      insert into printers values (1, 'tenant-a', 'A', 'A', 'Disponivel', now(), 10), (2, 'tenant-b', 'B', 'B', 'Disponivel', now(), 20);
      insert into agent_printers values (10, 'tenant-a', 'offline', '{}'::jsonb), (20, 'tenant-b', 'connected', '{"progress":70}'::jsonb);
      insert into print_jobs values ('tenant-a', 1, 10, null, 'Peca A', 'printing', 1, now()), ('tenant-a', 1, 10, null, 'Fila A', 'queued', 1, now()), ('tenant-b', 2, 20, null, 'Peca B', 'printing', 1, now());
    `)
    let call = 0
    const scopedClient = { query: (sql, params) => ++call === 1 ? Promise.resolve({ rows: [{}] }) : client.query(sql, params) }
    const summary = await loadDashboardSummaryWithClient(scopedClient, 'tenant-a', { year: 2026, month: 1 })
    assert.deepEqual(summary.jobCounts, { active: 1, queued: 1, occupiedPrinters: 1 })
    assert.equal(summary.printerCount, 1)
    assert.equal(summary.queuePrinters[0].name, 'A')
    assert.equal(summary.queuePrinters[0].agentStatus, 'offline')
    assert.equal(summary.queuePrinters[0].progress, null)
    assert.equal(summary.queuePrinters[0].queued, 1)
    assert.deepEqual(summary.offlinePrinters, [{ name: 'A' }])
  } finally {
    await client.query('rollback')
    await client.end()
  }
})

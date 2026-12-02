import test from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

process.env.DATABASE_URL = ''
const { autoAssignPlatformSupport } = await import('../src/services/tenantAuditRequests.js')
const port = Number(process.env.FILA_SUPPORT_TEST_PORT || 0)

test('distribuicao PostgreSQL compara responsavel textual com usuario bigint e equilibra a carga aberta', {
  skip: !port && 'Defina FILA_SUPPORT_TEST_PORT para uma instancia local descartavel.'
}, async () => {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Porta de teste invalida.')
  const client = new pg.Client({ host: '127.0.0.1', port, database: 'rls_test', user: 'rls_owner', connectionTimeoutMillis: 3000 })
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`
      create temp table users (id bigint primary key, role text, status text);
      create temp table platform_super_admins (user_id bigint, status text);
      create temp table tenant_audit_requests (
        id text primary key, tenant_id text, request_kind text, status text,
        chat_assigned_to text, created_at timestamptz, chat_assigned_at timestamptz,
        support_status text default 'new', reviewed_by text, updated_at timestamptz
      );
      insert into users values
        (9007199254740993, 'platform_super_admin', 'active'),
        (9007199254740994, 'platform_super_admin', 'active'),
        (3, 'platform_super_admin', 'inactive'),
        (4, 'platform_super_admin', 'active');
      insert into platform_super_admins values
        (9007199254740993, 'active'), (9007199254740994, 'active'), (3, 'active'), (4, 'inactive');
      insert into tenant_audit_requests (id, tenant_id, request_kind, status, chat_assigned_to, created_at) values
        ('load-1', 'tenant-a', 'support', 'under_review', '9007199254740993', now()),
        ('load-2', 'tenant-b', 'support', 'approved', '9007199254740993', now()),
        ('closed-load', 'tenant-a', 'support', 'closed', '9007199254740994', now()),
        ('legacy-load', 'tenant-a', 'support', 'under_review', 'legacy-admin', now()),
        ('first', 'tenant-a', 'support', 'pending', null, '2026-01-01'),
        ('second', 'tenant-b', 'support', 'pending', null, '2026-01-02'),
        ('third', 'tenant-a', 'support', 'pending', null, '2026-01-03'),
        ('privacy', 'tenant-a', 'privacy', 'pending', null, '2026-01-01'),
        ('closed', 'tenant-b', 'support', 'closed', null, '2026-01-01'),
        ('unselected', 'tenant-a', 'support', 'pending', null, '2026-01-01');
    `)
    const assigned = await autoAssignPlatformSupport(
      ['third', 'privacy', 'first', 'closed', 'second', 'load-1'],
      (sql, params) => client.query(sql, params)
    )
    assert.deepEqual(assigned, [
      { id: 'first', tenant_id: 'tenant-a', chat_assigned_to: '9007199254740994', support_status: 'in_progress' },
      { id: 'second', tenant_id: 'tenant-b', chat_assigned_to: '9007199254740994', support_status: 'in_progress' },
      { id: 'third', tenant_id: 'tenant-a', chat_assigned_to: '9007199254740993', support_status: 'in_progress' }
    ])
    const persisted = (await client.query(`select id, status, reviewed_by, chat_assigned_at is not null as assigned
      from tenant_audit_requests where id = any($1::text[]) order by id`, [['first', 'second', 'third']])).rows
    assert.deepEqual(persisted, [
      { id: 'first', status: 'under_review', reviewed_by: '9007199254740994', assigned: true },
      { id: 'second', status: 'under_review', reviewed_by: '9007199254740994', assigned: true },
      { id: 'third', status: 'under_review', reviewed_by: '9007199254740993', assigned: true }
    ])
    assert.equal((await client.query(`select count(*)::int as count from tenant_audit_requests
      where id in ('privacy', 'closed', 'unselected') and chat_assigned_to is null`)).rows[0].count, 3)
    assert.deepEqual(await autoAssignPlatformSupport(['first', 'second', 'third'], (sql, params) => client.query(sql, params)), [])
  } finally {
    await client.query('rollback')
    await client.end()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Load the real services with a pool double that rejects unscoped support SQL.
// No connection or migration is executed by these tests.
const fixtureKey = `supportRls${Date.now()}`
const fixture = { admin: false, tenant: null, calls: [], rows: [] }
globalThis[fixtureKey] = fixture
const poolModule = String.raw`
  const state = globalThis[${JSON.stringify(fixtureKey)}];
  export const hasDatabase = true;
  export const query = async (sql, params = []) => {
    state.calls.push({ sql, params, admin: state.admin, tenant: state.tenant });
    const readsSupport = /tenant_audit_request/.test(sql) && /^\s*(select|update|insert|with)\b/i.test(sql);
    if (readsSupport && !state.admin && !state.tenant) throw new Error('Missing support RLS context');
    return { rowCount: state.rows.length, rows: state.rows };
  };
  export const withPlatformAdmin = async (callback) => {
    state.admin = true;
    try { return await callback({ query }); } finally { state.admin = false; }
  };
  export const withTenant = async (tenant, callback) => {
    state.tenant = tenant;
    try { return await callback({ query }); } finally { state.tenant = null; }
  };
`
const poolUrl = `data:text/javascript;base64,${Buffer.from(poolModule).toString('base64')}`
const load = async (file) => {
  const url = new URL(file, import.meta.url)
  let source = await readFile(url, 'utf8')
  source = source.replace(/from (['"])(\.[^'"]+)\1/g, (_match, quote, specifier) => {
    const target = specifier.endsWith('/db/pool.js') || specifier === './pool.js' ? poolUrl : new URL(specifier, url).href
    return `from ${quote}${target}${quote}`
  })
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}
const requests = await load('../src/services/tenantAuditRequests.js')
const platform = await load('../src/services/platformAdmin.js')
const retention = await load('../src/jobs/privacyRequestRetention.js')
const sla = await load('../src/jobs/supportSlaWatchdog.js')
const attachments = await load('../src/jobs/supportAttachmentCleanup.js')
const migration = await load('../src/db/migrate.js')
const reset = (rows = []) => { fixture.rows = rows; fixture.calls = []; fixture.admin = false; fixture.tenant = null }
const row = { id: 'request-1', tenant_id: 'a', requested_by: 'user-a', status: 'pending', request_kind: 'support', scope: {} }

test('defaults administrativos e jobs mantem contexto privilegiado nas consultas de suporte', async () => {
  reset([row])
  const admin = { id: 'admin' }
  await requests.listPlatformAuditRequests(admin)
  await requests.getPlatformSupportContact(admin, row.id)
  await requests.updatePlatformSupportRequest(admin, row.id, { reason: 'Atendimento iniciado.' })
  await requests.updatePlatformSupportMetadata(admin, row.id)
  await requests.getPlatformSupportMetrics()
  await requests.snoozePlatformSupport(admin, row.id, new Date(Date.now() + 60_000).toISOString())
  await requests.platformAuditMessages(row.id, {}, admin)
  await requests.getPlatformAuditChatReport(row.id, {}, admin)
  await requests.addPlatformAuditMessage(admin, row.id, 'Resposta de suporte.')
  await requests.closePlatformAuditChat(admin, row.id)
  await requests.reopenPlatformSupportChat(admin, row.id, 'Cliente respondeu novamente.')
  await requests.decidePlatformAuditRequest(admin, row.id, true, 'Acesso temporario aprovado.')
  await requests.claimPlatformAuditChat(admin, row.id)
  await requests.transferPlatformAuditChat(admin, row.id, 'other-admin', 'Transferencia solicitada.')
  await requests.addPlatformChatCollaborator(admin, row.id, 'other-admin')
  await requests.bulkUpdatePlatformSupport(admin, [row.id], 'claim')
  await requests.autoAssignPlatformSupport([row.id])
  await platform.requireApprovedDataAccess(admin, row.id, 'a')
  await platform.getTenantAuditReport(admin, row.id, 'a')
  await platform.listPlatformSupportHistory(admin, row.id)
  await assert.rejects(requests.getPlatformPrivacyPortabilityExport(row.id), /encerramento/)
  assert.ok(fixture.calls.length > 25)
  assert.ok(fixture.calls.filter(({ sql }) => /tenant_audit_request/.test(sql)).every((call) => call.admin))
  reset()
  await retention.runPrivacyRequestRetention()
  await sla.runSupportSlaWatchdog()
  await attachments.cleanupExpiredSupportAttachments()
  assert.equal(fixture.calls.length, 4)
  assert.ok(fixture.calls.every((call) => call.admin))
  assert.equal(fixture.admin, false)
})

test('consultas do solicitante continuam vinculadas ao tenant e ocultam notas internas', async () => {
  reset([row])
  const user = { id: 'user-a', tenantId: 'a' }
  await requests.listTenantAuditRequests(user)
  await requests.listTenantAuditMessages(user, row.id)
  assert.ok(fixture.calls.every((call) => call.tenant === 'a' && !call.admin))
  assert.ok(fixture.calls.some(({ sql, params }) => sql.includes('requested_by::text = $3') && params[2] === user.id))
  assert.ok(fixture.calls.some(({ sql }) => sql.includes("visibility = 'public'")))
})

test('migracao emite RLS forcado e backfills administrativos nas tres tabelas de suporte', async () => {
  reset()
  await migration.migrate()
  for (const table of ['tenant_audit_requests', 'tenant_audit_request_messages', 'tenant_audit_request_attachments']) {
    const sql = fixture.calls.map((call) => call.sql).filter((statement) => statement.includes(table)).join('\n')
    assert.match(sql, new RegExp(`alter table ${table}\\s+force row level security`))
    const policy = fixture.calls.find(({ sql }) => sql.includes(`create policy\n          ${table}_tenant_isolation`))
    assert.ok(policy, `Missing policy for ${table}`)
    assert.equal((policy.sql.match(/app\.platform_admin/g) || []).length, 2)
    assert.equal((policy.sql.match(/app\.tenant_id/g) || []).length, 2)
  }
  const backfills = fixture.calls.filter(({ sql }) => /update tenant_audit_requests|for target in/.test(sql))
  assert.equal(backfills.length, 4)
  assert.ok(backfills.every((call) => call.admin))
})

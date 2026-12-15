import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { assertLegacyRollbackFixture, seedLegacyRollbackFixture } from './windows-legacy-rollback-fixture.mjs'

// Synthetic schema checked against AgentLocalOperationsStore.MigrateSchema at
// agent-v0.1.37: base CREATE TABLE statements plus the columns added by EnsureColumn
// and six explicit indexes. This does not execute the released 0.1.37 binary.
async function legacyDatabase(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'FilaAgent-E2E-legacy-rollback-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = path.join(directory, 'operations.sqlite')
  const database = new DatabaseSync(databasePath)
  try {
    database.exec(`
      CREATE TABLE processed_commands(command_id TEXT PRIMARY KEY,command_type TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('processing','completed')),result_json TEXT,created_at TEXT NOT NULL,completed_at TEXT);
      CREATE TABLE command_completions(command_id TEXT PRIMARY KEY,result_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at TEXT,last_error TEXT);
      CREATE TABLE agent_events(id INTEGER PRIMARY KEY AUTOINCREMENT,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'pending',next_retry_at TEXT,last_error TEXT,updated_at TEXT);
      CREATE TABLE local_states(entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,state_json TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(entity_type,entity_id));
      CREATE TABLE production_metrics(id INTEGER PRIMARY KEY AUTOINCREMENT,print_job_id TEXT NOT NULL,idempotency_key TEXT NOT NULL UNIQUE,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at TEXT,last_error TEXT,status TEXT NOT NULL DEFAULT 'pending');
      CREATE TABLE production_job_monitors(print_job_id TEXT PRIMARY KEY,command_id TEXT NOT NULL,printer_json TEXT NOT NULL,started_at TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX command_completions_created_idx ON command_completions(created_at);
      CREATE INDEX processed_commands_completed_idx ON processed_commands(completed_at) WHERE state='completed';
      CREATE INDEX agent_events_created_idx ON agent_events(created_at);
      CREATE INDEX agent_events_retry_idx ON agent_events(status,next_retry_at,id);
      CREATE INDEX production_metrics_created_idx ON production_metrics(created_at);
      CREATE INDEX production_metrics_retry_idx ON production_metrics(status,next_retry_at,id);
      PRAGMA user_version=8;
    `)
  } finally { database.close() }
  return databasePath
}

function mutate(databasePath, sql) {
  const database = new DatabaseSync(databasePath)
  try { database.exec(sql) } finally { database.close() }
}

test('synthetic legacy schema enforces the baseline command state constraint', async t => {
  const databasePath = await legacyDatabase(t)
  assert.throws(() => mutate(databasePath,
    "INSERT INTO processed_commands VALUES('invalid','printer_status','invented',NULL,'2026-01-01',NULL);"), /CHECK constraint failed/)
})

test('legacy rollback verifier rejects loss of a baseline retry index', async t => {
  const databasePath = await legacyDatabase(t)
  const expected = seedLegacyRollbackFixture(databasePath)
  mutate(databasePath, 'DROP INDEX agent_events_retry_idx;')
  assert.throws(() => assertLegacyRollbackFixture(databasePath, expected), /schema must match/)
})

test('legacy rollback verifier rejects changing the baseline partial completion index', async t => {
  const databasePath = await legacyDatabase(t)
  const expected = seedLegacyRollbackFixture(databasePath)
  mutate(databasePath, 'DROP INDEX processed_commands_completed_idx; CREATE INDEX processed_commands_completed_idx ON processed_commands(completed_at);')
  assert.throws(() => assertLegacyRollbackFixture(databasePath, expected), /schema must match/)
})

test('legacy rollback verifier rejects migrated database even if a new host becomes healthy', async t => {
  const databasePath = await legacyDatabase(t)
  const expected = seedLegacyRollbackFixture(databasePath)
  mutate(databasePath, 'PRAGMA user_version=11;')
  assert.throws(() => assertLegacyRollbackFixture(databasePath, expected), /schema 8/)
})

test('legacy rollback verifier rejects candidate schema even if only user_version is restored', async t => {
  const databasePath = await legacyDatabase(t)
  const expected = seedLegacyRollbackFixture(databasePath)
  mutate(databasePath, 'CREATE TABLE print_start_identities(start_command_id TEXT PRIMARY KEY);')
  assert.throws(() => assertLegacyRollbackFixture(databasePath, expected), /schema must match/)
})

for (const table of ['processed_commands', 'command_completions', 'agent_events', 'local_states', 'production_metrics']) {
  test(`legacy rollback verifier rejects loss of ${table}`, async t => {
    const databasePath = await legacyDatabase(t)
    const expected = seedLegacyRollbackFixture(databasePath)
    mutate(databasePath, `DELETE FROM ${table};`)
    assert.throws(() => assertLegacyRollbackFixture(databasePath, expected), /preserve/)
  })
}

test('legacy rollback verifier rejects changed retry metadata without losing the queued row', async t => {
  const databasePath = await legacyDatabase(t)
  const expected = seedLegacyRollbackFixture(databasePath)
  mutate(databasePath, 'UPDATE production_metrics SET attempts=0,next_retry_at=NULL;')
  assert.throws(() => assertLegacyRollbackFixture(databasePath, expected), /preserve production_metrics/)
})

test('legacy rollback verifier rejects a print monitor introduced during recovery', async t => {
  const databasePath = await legacyDatabase(t)
  const expected = seedLegacyRollbackFixture(databasePath)
  mutate(databasePath, "INSERT INTO production_job_monitors VALUES('unexpected','unexpected','{}','2026-01-01','2026-01-01');")
  assert.throws(() => assertLegacyRollbackFixture(databasePath, expected), /without inventing a print monitor/)
})

test('legacy rollback verifier accepts restored schema and preserved retries and results', async t => {
  const databasePath = await legacyDatabase(t)
  const expected = seedLegacyRollbackFixture(databasePath)
  const snapshotPath = `${databasePath}.snapshot`
  await copyFile(databasePath, snapshotPath)
  mutate(databasePath, 'PRAGMA user_version=11; DELETE FROM command_completions;')
  await copyFile(snapshotPath, databasePath)
  assertLegacyRollbackFixture(databasePath, expected)
  assert.throws(() => seedLegacyRollbackFixture(databasePath), /UNIQUE constraint/)
  assertLegacyRollbackFixture(databasePath, expected)
})

test('legacy fixture refuses missing files and newer databases without creating or modifying them', async t => {
  const databasePath = await legacyDatabase(t)
  assert.throws(() => seedLegacyRollbackFixture(`${databasePath}.missing`))
  mutate(databasePath, 'PRAGMA user_version=11;')
  assert.throws(() => seedLegacyRollbackFixture(databasePath), /schema 8/)
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    assert.equal(database.prepare('SELECT count(*) AS count FROM processed_commands').get().count, 0)
  } finally { database.close() }
})

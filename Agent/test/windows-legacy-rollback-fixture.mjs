import assert from 'node:assert/strict'
import { closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const sentinel = 'e2e-legacy-rollback'
const createdAt = '2026-01-01T00:00:00.000Z'
const retryAt = '2999-01-01T00:00:00.000Z'
const tables = ['agent_events', 'command_completions', 'local_states', 'processed_commands', 'production_job_monitors', 'production_metrics']
const queries = {
  processed_commands: 'SELECT * FROM processed_commands WHERE command_id=?',
  command_completions: 'SELECT * FROM command_completions WHERE command_id=?',
  agent_events: 'SELECT * FROM agent_events WHERE event_type=?',
  local_states: 'SELECT * FROM local_states WHERE entity_type=?',
  production_metrics: 'SELECT * FROM production_metrics WHERE idempotency_key=?'
}

function requireLegacySchema(database) {
  assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(database.prepare('PRAGMA user_version').get().user_version, 8,
    'legacy rollback must return schema 8 before the 0.1.37 host can reopen it')
  const actualTables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all()
    .map(row => row.name)
  assert.deepEqual(actualTables, tables, 'legacy schema must match the six baseline tables')
}

function schema(database) {
  return database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all()
}

// Seed only a disposable baseline database while its actual 0.1.37 host is stopped.
// This helper never creates a database or adds schema objects: the strict legacy
// preflight must examine the baseline structure, without an E2E trigger bypass.
// The installer E2E uses it before any successful upgrade; the legacy guard
// still prevents that scenario from completing until the transition is supported.
export function seedLegacyRollbackFixture(databasePath) {
  const existing = openSync(databasePath, 'r+')
  let database
  let transaction = false
  try {
    database = new DatabaseSync(databasePath)
    requireLegacySchema(database)
    assert.equal(database.prepare('SELECT count(*) AS count FROM production_job_monitors').get().count, 0,
      'legacy rollback fixture requires an idle test baseline')
    database.exec('BEGIN IMMEDIATE;')
    transaction = true
    const result = JSON.stringify({ success: true, sentinel })
    database.prepare('INSERT INTO processed_commands(command_id,command_type,state,result_json,created_at,completed_at) VALUES(?,?,?,?,?,?)')
      .run(sentinel, 'printer_status', 'completed', result, createdAt, createdAt)
    database.prepare('INSERT INTO command_completions(command_id,result_json,created_at,attempts,next_retry_at,last_error) VALUES(?,?,?,?,?,?)')
      .run(sentinel, result, createdAt, 3, retryAt, 'legacy completion retry sentinel')
    database.prepare('INSERT INTO agent_events(event_type,payload_json,created_at,attempts,status,next_retry_at,last_error,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(sentinel, '{"sentinel":"keep-legacy-event"}', createdAt, 2, 'retrying', retryAt, 'legacy event retry sentinel', createdAt)
    database.prepare('INSERT INTO local_states(entity_type,entity_id,state_json,updated_at) VALUES(?,?,?,?)')
      .run(sentinel, sentinel, '{"sentinel":"keep-legacy-local-state"}', createdAt)
    database.prepare('INSERT INTO production_metrics(print_job_id,idempotency_key,payload_json,created_at,attempts,next_retry_at,last_error,status) VALUES(?,?,?,?,?,?,?,?)')
      .run(sentinel, sentinel, '{"sentinel":"keep-legacy-metric"}', createdAt, 4, retryAt, 'legacy metric retry sentinel', 'pending')
    database.exec('COMMIT;')
    transaction = false
    return {
      schema: schema(database),
      rows: Object.fromEntries(Object.entries(queries).map(([table, query]) => [table, database.prepare(query).all(sentinel)]))
    }
  } finally {
    if (transaction) database.exec('ROLLBACK;')
    database?.close()
    closeSync(existing)
  }
}

export function assertLegacyRollbackFixture(databasePath, expected) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    requireLegacySchema(database)
    assert.deepEqual(schema(database), expected.schema, 'restored legacy schema must match the pre-update baseline')
    for (const [table, query] of Object.entries(queries)) {
      assert.deepEqual(database.prepare(query).all(sentinel), expected.rows[table],
        `rollback must preserve ${table}, including payload, result, attempts and retry metadata`)
    }
    assert.equal(database.prepare('SELECT count(*) AS count FROM production_job_monitors').get().count, 0,
      'rollback must preserve the idle baseline without inventing a print monitor')
  } finally { database.close() }
}

import assert from 'node:assert/strict'
import { open } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'

const createdAt = '2026-01-01T00:00:00.000Z'
const retryAt = '2999-01-01T00:00:00.000Z'
const resultJson = '{"success":true,"sentinel":"before-candidate-validation"}'

// Only called against an absent file in the E2E's isolated data directory.
export async function createRollbackDatabaseFixture(databasePath) {
  const reservation = await open(databasePath, 'wx')
  await reservation.close()
  const database = new DatabaseSync(databasePath)
  try {
    database.exec(`
      CREATE TABLE processed_commands(command_id TEXT PRIMARY KEY,command_type TEXT NOT NULL,state TEXT NOT NULL,result_json TEXT,created_at TEXT NOT NULL,completed_at TEXT);
      CREATE TABLE command_completions(command_id TEXT PRIMARY KEY,result_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at TEXT,last_error TEXT);
      CREATE TABLE agent_events(id INTEGER PRIMARY KEY AUTOINCREMENT,event_type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'pending',next_retry_at TEXT,last_error TEXT,updated_at TEXT);
      CREATE TABLE e2e_migration_probe(migrations INTEGER NOT NULL);
      INSERT INTO e2e_migration_probe VALUES(0);
      CREATE TRIGGER e2e_record_migration AFTER UPDATE ON agent_events
        WHEN NEW.event_type='e2e_migration'
        BEGIN UPDATE e2e_migration_probe SET migrations=migrations+1; END;
      PRAGMA user_version=8;
    `)
    database.prepare('INSERT INTO processed_commands VALUES(?,?,?,?,?,?)')
      .run('e2e-completed-command', 'printer_status', 'completed', resultJson, createdAt, createdAt)
    database.prepare('INSERT INTO command_completions VALUES(?,?,?,?,?,?)')
      .run('e2e-completed-command', resultJson, createdAt, 3, retryAt, 'isolated retry sentinel')
    database.prepare('INSERT INTO agent_events(event_type,payload_json,created_at,attempts,status,next_retry_at,last_error,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('e2e_migration', '{"sentinel":"keep-outbox"}', createdAt, 2, 'retrying', retryAt, 'isolated event sentinel', createdAt)
  } finally {
    database.close()
  }
}

export function checkpointRollbackDatabase(databasePath) {
  const database = new DatabaseSync(databasePath)
  try {
    database.exec('PRAGMA busy_timeout=5000; PRAGMA wal_checkpoint(TRUNCATE);')
    assert.equal(database.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete')
  } finally {
    database.close()
  }
}

export function readRollbackMigrationCount(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return database.prepare('SELECT migrations FROM e2e_migration_probe').get().migrations
  } finally {
    database.close()
  }
}

export function assertRollbackDatabaseFixture(databasePath, expectedMigrationCount = 1) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 11,
      'restored host must reopen the database at the supported schema')
    // Candidate validation increments this once. A genuine snapshot restore erases
    // that increment before the restored host migrates again; binary-only rollback
    // leaves two increments and fails even though /healthz becomes healthy.
    assert.equal(database.prepare('SELECT migrations FROM e2e_migration_probe').get().migrations, expectedMigrationCount,
      'candidate migration must be undone before the restored host migrates again')
    const command = database.prepare('SELECT * FROM processed_commands WHERE command_id=?').get('e2e-completed-command')
    assert.equal(command.state, 'completed')
    assert.equal(command.result_json, resultJson)
    const completion = database.prepare('SELECT * FROM command_completions WHERE command_id=?').get('e2e-completed-command')
    assert.equal(completion.result_json, resultJson)
    assert.equal(completion.attempts, 3)
    assert.equal(completion.next_retry_at, retryAt)
    assert.equal(completion.last_error, 'isolated retry sentinel')
    const event = database.prepare('SELECT * FROM agent_events WHERE event_type=?').get('e2e_migration')
    assert.equal(event.payload_json, '{"sentinel":"keep-outbox"}')
    assert.equal(event.attempts, 2)
    assert.equal(event.status, 'retrying')
    assert.equal(event.next_retry_at, retryAt)
    assert.equal(event.last_error, 'isolated event sentinel')
  } finally {
    database.close()
  }
}

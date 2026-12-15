import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { assertRollbackDatabaseFixture, checkpointRollbackDatabase, createRollbackDatabaseFixture } from './windows-update-rollback-fixture.mjs'

const simulateMigration = databasePath => {
  const database = new DatabaseSync(databasePath)
  try {
    database.exec("UPDATE agent_events SET status=coalesce(status,'pending'),updated_at=coalesce(updated_at,created_at); PRAGMA user_version=11;")
  } finally {
    database.close()
  }
}

test('rollback fixture detects binary-only rollback after the restored host migrates again', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'FilaAgent-E2E-rollback-fixture-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = path.join(directory, 'operations.sqlite')
  await createRollbackDatabaseFixture(databasePath)
  simulateMigration(databasePath)
  simulateMigration(databasePath)
  assert.throws(() => assertRollbackDatabaseFixture(databasePath), /candidate migration must be undone/)
})

test('rollback fixture accepts restored database and catches missing outbox or command data', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'FilaAgent-E2E-rollback-fixture-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = path.join(directory, 'operations.sqlite')
  const backupPath = path.join(directory, 'snapshot.sqlite')
  await createRollbackDatabaseFixture(databasePath)
  await assert.rejects(createRollbackDatabaseFixture(databasePath), { code: 'EEXIST' })
  checkpointRollbackDatabase(databasePath)
  await copyFile(databasePath, backupPath)
  simulateMigration(databasePath)
  await copyFile(backupPath, databasePath)
  simulateMigration(databasePath)
  assertRollbackDatabaseFixture(databasePath)
  const database = new DatabaseSync(databasePath)
  try {
    database.exec('DELETE FROM command_completions')
  } finally {
    database.close()
  }
  assert.throws(() => assertRollbackDatabaseFixture(databasePath))
})

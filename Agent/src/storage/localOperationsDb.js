import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'

import {
  getAgentLocalPaths
} from './localPaths.js'

const parseResult = (
  value
) => {
  try {
    return JSON.parse(
      String(value || '{}')
    )
  } catch {
    return {
      success: false,
      error: 'Resultado local de comando invalido.'
    }
  }
}

const requiredCommandId = (
  commandId
) => {
  const normalized =
    String(commandId || '')
      .trim()

  if (!normalized) {
    throw new Error(
      'command_id local obrigatorio.'
    )
  }

  return normalized
}

const now = () =>
  new Date()
    .toISOString()

const CURRENT_SCHEMA_VERSION =
  8

const migrateSchema = (
  database
) => {
  const current =
    Number(
      database.prepare(
        'pragma user_version'
      ).get().user_version ||
      0
    )

  if (
    current >
    CURRENT_SCHEMA_VERSION
  ) {
    throw new Error(
      'Banco local do Agent foi criado por uma versao mais recente.'
    )
  }

  database.exec(
    `
      begin immediate;

      create table if not exists processed_commands (
        command_id text primary key,
        command_type text not null,
        state text not null check (state in ('processing', 'completed')),
        result_json text,
        created_at text not null,
        completed_at text
      );

      create table if not exists command_completions (
        command_id text primary key,
        result_json text not null,
        created_at text not null
      );

      create index if not exists command_completions_created_idx
        on command_completions (created_at);

      pragma user_version = 1;

      create table if not exists agent_events (
        id integer primary key autoincrement,
        event_type text not null,
        payload_json text not null,
        created_at text not null,
        attempts integer not null default 0,
        status text not null default 'pending',
        next_retry_at text,
        last_error text,
        updated_at text
      );

      create index if not exists agent_events_created_idx
        on agent_events (created_at);

      pragma user_version = 2;

      create table if not exists local_states (
        entity_type text not null,
        entity_id text not null,
        state_json text not null,
        updated_at text not null,
        primary key (entity_type, entity_id)
      );

      pragma user_version = 3;

      create table if not exists production_metrics (
        id integer primary key autoincrement,
        print_job_id text not null,
        idempotency_key text not null unique,
        payload_json text not null,
        created_at text not null,
        attempts integer not null default 0
      );

      create index if not exists production_metrics_created_idx
        on production_metrics (created_at);

      pragma user_version = 4;

      create table if not exists production_job_monitors (
        print_job_id text primary key,
        command_id text not null,
        printer_json text not null,
        started_at text not null,
        created_at text not null
      );

      pragma user_version = 5;

      create index if not exists processed_commands_completed_idx
        on processed_commands (completed_at)
        where state = 'completed';

      pragma user_version = 6;
      commit;
    `
  )

  database.exec('begin immediate')
  try {
  const eventColumns = database.prepare('pragma table_info(agent_events)').all().map(column => column.name)
  if (!eventColumns.includes('status')) database.exec("alter table agent_events add column status text not null default 'pending'")
  if (!eventColumns.includes('next_retry_at')) database.exec('alter table agent_events add column next_retry_at text')
  if (!eventColumns.includes('last_error')) database.exec('alter table agent_events add column last_error text')
  if (!eventColumns.includes('updated_at')) database.exec('alter table agent_events add column updated_at text')
  database.exec("update agent_events set status = coalesce(status, 'pending'), updated_at = coalesce(updated_at, created_at)")
  database.exec('create index if not exists agent_events_retry_idx on agent_events (status, next_retry_at, id)')

  const completionColumns = database.prepare('pragma table_info(command_completions)').all().map(column => column.name)
  if (!completionColumns.includes('attempts')) database.exec('alter table command_completions add column attempts integer not null default 0')
  if (!completionColumns.includes('next_retry_at')) database.exec('alter table command_completions add column next_retry_at text')
  if (!completionColumns.includes('last_error')) database.exec('alter table command_completions add column last_error text')

  const metricColumns = database.prepare('pragma table_info(production_metrics)').all().map(column => column.name)
  if (!metricColumns.includes('next_retry_at')) database.exec('alter table production_metrics add column next_retry_at text')
  if (!metricColumns.includes('last_error')) database.exec('alter table production_metrics add column last_error text')
  if (!metricColumns.includes('status')) database.exec("alter table production_metrics add column status text not null default 'pending'")
  database.exec("update production_metrics set status = coalesce(status, 'pending')")
  database.exec('create index if not exists production_metrics_retry_idx on production_metrics (status, next_retry_at, id)')
  database.exec(`pragma user_version = ${CURRENT_SCHEMA_VERSION}`)
    database.exec('commit')
  } catch (error) {
    database.exec('rollback')
    throw error
  }

  return CURRENT_SCHEMA_VERSION
}

export const createLocalOperationsDb = (
  {
    databasePath =
      getAgentLocalPaths()
        .database
  } = {}
) => {
  mkdirSync(
    path.dirname(
      databasePath
    ),
    {
      recursive: true
    }
  )

  const database =
    new DatabaseSync(
      databasePath
    )

  database.exec(
    `
      pragma journal_mode = WAL;
      pragma foreign_keys = ON;
      pragma busy_timeout = 5000;
    `
  )

  const schemaVersion =
    migrateSchema(
      database
    )

  const findCommand =
    database.prepare(
      `
        select
          command_id,
          command_type,
          state,
          result_json,
          created_at,
          completed_at
        from processed_commands
        where command_id = ?
        limit 1
      `
    )

  const insertCommand =
    database.prepare(
      `
        insert into processed_commands (
          command_id,
          command_type,
          state,
          created_at
        ) values (?, ?, 'processing', ?)
      `
    )

  const completeCommand =
    database.prepare(
      `
        update processed_commands
        set
          state = 'completed',
          result_json = ?,
          completed_at = ?
        where command_id = ?
          and state = 'processing'
      `
    )

  const upsertCompletion =
    database.prepare(
      `
        insert into command_completions (
          command_id,
          result_json,
          created_at
        ) values (?, ?, ?)
        on conflict (command_id) do update set
          result_json = excluded.result_json
      `
    )

  const listCompletions =
    database.prepare(
      `
        select
          command_id,
          result_json,
          created_at,
          attempts,
          next_retry_at,
          last_error
        from command_completions
        where next_retry_at is null or next_retry_at <= ?
        order by created_at asc
        limit ?
      `
    )

  const deleteCompletion =
    database.prepare(
      `
        delete from command_completions
        where command_id = ?
      `
    )

  const listInterruptedCommands =
    database.prepare(
      `
        select
          command_id,
          command_type
        from processed_commands
        where state = 'processing'
        order by created_at asc
      `
    )

  const insertEvent =
    database.prepare(
      `
        insert into agent_events (
          event_type,
          payload_json,
          created_at,
          updated_at
        ) values (?, ?, ?, ?)
      `
    )

  const listEvents =
    database.prepare(
      `
        select
          id,
          event_type,
          payload_json,
          created_at, attempts, status, next_retry_at, last_error, updated_at
        from agent_events
        where status in ('pending', 'retrying')
          and (next_retry_at is null or next_retry_at <= ?)
        order by id asc
        limit ?
      `
    )

  const acknowledgeEvent =
    database.prepare(
      `
        delete from agent_events
        where id = ?
      `
    )

  const incrementEventAttempts =
    database.prepare(
      `
        update agent_events
        set attempts = attempts + 1,
            status = 'retrying',
            next_retry_at = ?,
            last_error = ?,
            updated_at = ?
        where id = ?
      `
    )

  const retryCompletion = database.prepare(`
    update command_completions set attempts = attempts + 1, next_retry_at = ?, last_error = ? where command_id = ?
  `)
  const listDeadLetterProductionMetrics = database.prepare("select count(*) as count from production_metrics where status = 'dead_letter'")
  const listDeadLetterProductionMetricDetails = database.prepare("select id, print_job_id, idempotency_key, payload_json, created_at, attempts, last_error from production_metrics where status = 'dead_letter' order by id desc limit ?")

  const deadLetterEvent = database.prepare(`
    update agent_events set attempts = attempts + 1, status = 'dead_letter', next_retry_at = null,
      last_error = ?, updated_at = ? where id = ?
  `)
  const listDeadLetterEvents = database.prepare("select id, event_type, payload_json, created_at, attempts, last_error, updated_at from agent_events where status = 'dead_letter' order by updated_at desc limit ?")

  const outboxEventCounts = database.prepare(`
    select status, count(*) as count from agent_events group by status
  `)

  const insertProductionMetric = database.prepare(`
    insert into production_metrics (print_job_id, idempotency_key, payload_json, created_at)
    values (?, ?, ?, ?)
    on conflict (idempotency_key) do nothing
  `)
  const findProductionMetric = database.prepare('select id, print_job_id, payload_json, status from production_metrics where idempotency_key = ?')
  const listProductionMetrics = database.prepare(`
    select id, print_job_id, idempotency_key, payload_json, created_at, attempts, next_retry_at, last_error, status
      from production_metrics where status = 'pending' and (next_retry_at is null or next_retry_at <= ?) order by id asc limit ?
  `)
  const incrementProductionMetricAttempts = database.prepare('update production_metrics set attempts = attempts + 1 where id = ?')
  const retryProductionMetric = database.prepare('update production_metrics set attempts = attempts + 1, next_retry_at = ?, last_error = ? where id = ?')
  const deadLetterProductionMetric = database.prepare("update production_metrics set attempts = attempts + 1, status = 'dead_letter', next_retry_at = null, last_error = ? where id = ?")
  const deleteProductionMetric = database.prepare('delete from production_metrics where id = ?')
  const upsertProductionJobMonitor = database.prepare(`
    insert into production_job_monitors (
      print_job_id, command_id, printer_json, started_at, created_at
    ) values (?, ?, ?, ?, ?)
    on conflict (print_job_id) do update set
      command_id = excluded.command_id,
      printer_json = excluded.printer_json,
      started_at = excluded.started_at
  `)
  const listProductionJobMonitors = database.prepare(`
    select print_job_id, command_id, printer_json, started_at, created_at
      from production_job_monitors order by created_at asc
  `)
  const deleteProductionJobMonitor = database.prepare(
    'delete from production_job_monitors where print_job_id = ?'
  )
  const findProductionJobMonitor = database.prepare('select command_id from production_job_monitors where print_job_id = ?')
  const deleteMatchingProductionJobMonitor = database.prepare('delete from production_job_monitors where print_job_id = ? and command_id = ?')

  const upsertLocalState =
    database.prepare(
      `
        insert into local_states (
          entity_type,
          entity_id,
          state_json,
          updated_at
        ) values (?, ?, ?, ?)
        on conflict (entity_type, entity_id)
        do update set
          state_json = excluded.state_json,
          updated_at = excluded.updated_at
      `
    )

  const getLocalState =
    database.prepare(
      `
        select
          entity_type,
          entity_id,
          state_json,
          updated_at
        from local_states
        where entity_type = ?
          and entity_id = ?
        limit 1
      `
    )

  const listLocalStatesByType = database.prepare(`
    select entity_type, entity_id, state_json, updated_at
      from local_states
     where entity_type = ?
     order by updated_at desc
     limit ?
  `)

  const deleteStaleLocalStates = database.prepare(
    'delete from local_states where updated_at < ?'
  )
  const deleteOldCompletedCommands = database.prepare(`
    delete from processed_commands
     where state = 'completed'
       and completed_at < ?
       and not exists (
         select 1 from command_completions
          where command_completions.command_id = processed_commands.command_id
       )
  `)
  const deleteExcessCompletedCommands = database.prepare(`
    delete from processed_commands
     where state = 'completed'
       and not exists (
         select 1 from command_completions
          where command_completions.command_id = processed_commands.command_id
       )
       and command_id in (
         select command_id
           from processed_commands as retained
          where retained.state = 'completed'
            and not exists (
              select 1 from command_completions
               where command_completions.command_id = retained.command_id
            )
          order by retained.completed_at desc, retained.command_id desc
          limit -1 offset ?
       )
  `)
  const countPendingOperations = database.prepare(`
    select
      (select count(*) from command_completions) as completions,
      (select count(*) from agent_events where status in ('pending', 'retrying')) as events,
      (select count(*) from production_metrics where status = 'pending') as metrics
  `)

  const begin = (
    command
  ) => {
    const commandId =
      requiredCommandId(
        command?.id
      )

    const existing =
      findCommand.get(
        commandId
      )

    if (!existing) {
      insertCommand.run(
        commandId,
        String(
          command?.type ||
          'unknown'
        ),
        now()
      )

      return {
        status: 'new'
      }
    }

    if (
      existing.state ===
      'completed'
    ) {
      return {
        status: 'completed',
        result: parseResult(
          existing.result_json
        )
      }
    }

    return {
      status: 'processing'
    }
  }

  const recordResult = (
    commandId,
    result
  ) => {
    const id =
      requiredCommandId(
        commandId
      )

    const serialized =
      JSON.stringify(
        result || {}
      )

    const completedAt = now()

    database.exec(
      'begin immediate'
    )

    try {
      const update =
        completeCommand.run(
          serialized,
          completedAt,
          id
        )

      if (update.changes !== 1) {
        throw new Error(
          'Comando local nao estava em processamento.'
        )
      }

      upsertCompletion.run(
        id,
        serialized,
        completedAt
      )

      database.exec(
        'commit'
      )
    } catch (error) {
      database.exec(
        'rollback'
      )
      throw error
    }
  }

  const queueCompletion = (
    commandId,
    result
  ) => {
    upsertCompletion.run(
      requiredCommandId(
        commandId
      ),
      JSON.stringify(
        result || {}
      ),
      now()
    )
  }

  const recoverInterruptedCommands = () => {
    const interrupted =
      listInterruptedCommands.all()

    for (
      const command
      of interrupted
    ) {
      recordResult(
        command.command_id,
        {
          success: command.command_type === 'start_print',
          ...(command.command_type === 'start_print' ? { result: { started: false, startConfirmation: 'unconfirmed' } } : {}),
          error:
            'Comando interrompido por reinicio do Fila Agent. A execucao nao foi repetida por seguranca.',
          code:
            'agent_restarted',
          commandType:
            command.command_type
        }
      )
    }

    return interrupted.length
  }

  const queueProductionMetrics = ({ printJobId, payload } = {}) => {
    const id = String(printJobId || '').trim()
    const key = String(payload?.idempotencyKey || '').trim()
    if (!id || !key) throw new Error('Production metric idempotente invalida.')
    const serialized = JSON.stringify(payload)
    insertProductionMetric.run(id, key, serialized, now())
    const existing = findProductionMetric.get(key)
    if (!existing || existing.print_job_id !== id || !isDeepStrictEqual(JSON.parse(existing.payload_json), JSON.parse(serialized))) {
      throw new Error('Conflito com captura de Production Job ja persistida.')
    }
    return Number(existing.id)
  }

  const queueProductionJobCompletion = ({ printJobId, commandId, payload } = {}) => {
    const jobId = String(printJobId || '').trim()
    const id = requiredCommandId(commandId)
    const key = `agent-${id}-completion`
    database.exec('begin immediate')
    try {
      const monitor = findProductionJobMonitor.get(jobId)
      if (!monitor) throw new Error('Monitor de Production Job nao encontrado.')
      if (monitor.command_id !== id) throw new Error('Comando do monitor de Production Job divergente.')
      const existing = findProductionMetric.get(key)
      if (existing) {
        const stored = JSON.parse(existing.payload_json)
        if (existing.print_job_id !== jobId || stored?.idempotencyKey !== key ||
          (stored.commandId != null && stored.commandId !== id) || !['completed', 'cancelled', 'failed'].includes(stored.status)) {
          throw new Error('Conflito com captura de Production Job ja persistida.')
        }
      }
      if (payload !== undefined) {
        if (payload?.commandId !== id || payload?.idempotencyKey !== key || !['completed', 'cancelled', 'failed'].includes(payload?.status)) {
          throw new Error('Captura terminal de Production Job invalida para o comando.')
        }
        queueProductionMetrics({ printJobId: jobId, payload })
      } else if (!existing) {
        database.exec('commit')
        return null
      }
      deleteMatchingProductionJobMonitor.run(jobId, id)
      database.exec('commit')
      return { queued: true }
    } catch (error) {
      try { database.exec('rollback') } catch { /* SQLite pode ter revertido a transacao automaticamente. */ }
      throw error
    }
  }

  return {
    databasePath,
    schemaVersion,
    begin,
    recordResult,
    queueCompletion,
    recoverInterruptedCommands,
    queueEvent: (
      eventType,
      payload = {}
    ) => {
      const type =
        String(
          eventType ||
          ''
        ).trim()

      if (!type) {
        throw new Error(
          'Tipo de evento local obrigatorio.'
        )
      }

      const event =
        insertEvent.run(
          type,
          JSON.stringify(
            payload || {}
          ),
          now(),
          now()
        )

      return Number(
        event.lastInsertRowid
      )
    },
    listPendingEvents: (
      limit = 20,
      asOf = now()
    ) =>
      listEvents.all(
        String(asOf),
        Math.max(
          1,
          Math.min(
            100,
            Number(limit) || 20
          )
        )
      ).map(
        event => ({
          id:
            Number(event.id),
          eventType:
            event.event_type,
          payload:
            parseResult(
              event.payload_json
            ),
          createdAt:
            event.created_at,
          attempts:
            Number(event.attempts || 0),
          status: event.status || 'pending',
          nextRetryAt: event.next_retry_at || null,
          lastError: event.last_error || null,
          updatedAt: event.updated_at || event.created_at
        })
      ),
    markEventAttempted: (eventId, { nextRetryAt = null, error = '' } = {}) => {
      incrementEventAttempts.run(
        nextRetryAt,
        String(error || '').slice(0, 500),
        now(),
        Number(eventId)
      )
    },
    deadLetterEvent: (eventId, error = '') => {
      deadLetterEvent.run(String(error || '').slice(0, 500), now(), Number(eventId))
    },
    getOutboxEventCounts: () => outboxEventCounts.all().reduce((counts, item) => {
      counts[item.status] = Number(item.count || 0)
      return counts
    }, { pending: 0, retrying: 0, dead_letter: 0 }),
    listDeadLetterEvents: (limit = 20) => listDeadLetterEvents.all(Math.max(1, Math.min(100, Number(limit) || 20))).map(event => ({
      id: Number(event.id),
      eventType: event.event_type,
      payload: parseResult(event.payload_json),
      createdAt: event.created_at,
      attempts: Number(event.attempts || 0),
      lastError: event.last_error || null,
      updatedAt: event.updated_at || null
    })),
    acknowledgeEvent: (
      eventId
    ) => {
      acknowledgeEvent.run(
        Number(eventId)
      )
    },
    queueProductionMetrics,
    queueProductionJobCompletion,
    listPendingProductionMetrics: (limit = 20, asOf = now()) => listProductionMetrics.all(String(asOf), Math.max(1, Math.min(100, Number(limit) || 20))).map((item) => ({
      id: Number(item.id),
      printJobId: item.print_job_id,
      payload: parseResult(item.payload_json),
      createdAt: item.created_at,
      attempts: Number(item.attempts || 0),
      nextRetryAt: item.next_retry_at || null,
      lastError: item.last_error || null
    })),
    markProductionMetricAttempted: (id) => { incrementProductionMetricAttempts.run(Number(id)) },
    retryProductionMetric: (id, { nextRetryAt = null, error = '' } = {}) => { retryProductionMetric.run(nextRetryAt, String(error || '').slice(0, 500), Number(id)) },
    deadLetterProductionMetric: (id, error = '') => { deadLetterProductionMetric.run(String(error || '').slice(0, 500), Number(id)) },
    getDeadLetterProductionMetricCount: () => Number(listDeadLetterProductionMetrics.get().count || 0),
    listDeadLetterProductionMetrics: (limit = 20) => listDeadLetterProductionMetricDetails.all(Math.max(1, Math.min(100, Number(limit) || 20))).map(item => ({
      id: Number(item.id),
      printJobId: item.print_job_id,
      idempotencyKey: item.idempotency_key,
      payload: parseResult(item.payload_json),
      createdAt: item.created_at,
      attempts: Number(item.attempts || 0),
      lastError: item.last_error || null
    })),
    acknowledgeProductionMetric: (id) => { deleteProductionMetric.run(Number(id)) },
    queueProductionJobMonitor: ({ printJobId, commandId, printer, startedAt } = {}) => {
      const jobId = String(printJobId || '').trim()
      const id = requiredCommandId(commandId)
      if (!jobId || !printer || typeof printer !== 'object') {
        throw new Error('Monitoramento local de Production Job invalido.')
      }
      upsertProductionJobMonitor.run(
        jobId,
        id,
        JSON.stringify(printer),
        String(startedAt || now()),
        now()
      )
    },
    listPendingProductionJobMonitors: () => listProductionJobMonitors.all().map((item) => ({
      printJobId: item.print_job_id,
      commandId: item.command_id,
      printer: parseResult(item.printer_json),
      startedAt: item.started_at,
      createdAt: item.created_at
    })),
    acknowledgeProductionJobMonitor: (printJobId) => {
      deleteProductionJobMonitor.run(String(printJobId || '').trim())
    },
    upsertLocalState: (
      entityType,
      entityId,
      state = {}
    ) => {
      const type =
        String(entityType || '').trim()
      const id =
        String(entityId || '').trim()

      if (!type || !id) {
        return
      }

      upsertLocalState.run(
        type,
        id,
        JSON.stringify(state || {}),
        now()
      )
    },
    getLocalState: (
      entityType,
      entityId
    ) => {
      const state =
        getLocalState.get(
          String(entityType || ''),
          String(entityId || '')
        )

      if (!state) {
        return null
      }

      return {
        entityType:
          state.entity_type,
        entityId:
          state.entity_id,
        state:
          parseResult(
            state.state_json
          ),
        updatedAt:
          state.updated_at
      }
    },
    listLocalStatesByType: (entityType, limit = 100) =>
      listLocalStatesByType.all(
        String(entityType || ''),
        Math.max(1, Math.min(500, Number(limit) || 100))
      ).map(state => ({
        entityType: state.entity_type,
        entityId: state.entity_id,
        state: parseResult(state.state_json),
        updatedAt: state.updated_at
      })),
    pruneLocalStates: (maxAgeMs = 30 * 24 * 60 * 60 * 1000) => {
      const age = Math.max(24 * 60 * 60 * 1000, Number(maxAgeMs) || 0)
      const cutoff = new Date(Date.now() - age).toISOString()
      return Number(deleteStaleLocalStates.run(cutoff).changes)
    },
    pruneLocalData: ({
      now: currentTime = Date.now(),
      completedCommandMaxAgeMs = 90 * 24 * 60 * 60 * 1000,
      maxCompletedCommands = 10_000,
      localStateMaxAgeMs = 30 * 24 * 60 * 60 * 1000
    } = {}) => {
      const ageMs = Math.max(30 * 24 * 60 * 60 * 1000, Number(completedCommandMaxAgeMs) || 0)
      const retainedCount = Math.max(1, Math.floor(Number(maxCompletedCommands) || 10_000))
      const stateAgeMs = Math.max(24 * 60 * 60 * 1000, Number(localStateMaxAgeMs) || 0)
      const commandCutoff = new Date(currentTime - ageMs).toISOString()
      const stateCutoff = new Date(currentTime - stateAgeMs).toISOString()

      database.exec('begin immediate')
      try {
        const localStatesRemoved = Number(deleteStaleLocalStates.run(stateCutoff).changes)
        const agedCommandsRemoved = Number(deleteOldCompletedCommands.run(commandCutoff).changes)
        const excessCommandsRemoved = Number(deleteExcessCompletedCommands.run(retainedCount).changes)
        database.exec('commit')
        return {
          localStatesRemoved,
          processedCommandsRemoved: agedCommandsRemoved + excessCommandsRemoved
        }
      } catch (error) {
        database.exec('rollback')
        throw error
      }
    },
    getPendingCounts: () => {
      const row = countPendingOperations.get()
      const completions = Number(row.completions || 0)
      const events = Number(row.events || 0)
      const metrics = Number(row.metrics || 0)
      return { completions, events, metrics, total: completions + events + metrics }
    },
    listPendingCompletions: (
      limit = 20,
      asOf = now()
    ) =>
      listCompletions.all(
        String(asOf),
        Math.max(
          1,
          Math.min(
            100,
            Number(limit) || 20
          )
        )
      )
        .map(
          completion => ({
            commandId:
              completion.command_id,
            result: parseResult(
              completion.result_json
            ),
            createdAt:
              completion.created_at,
            attempts: Number(completion.attempts || 0),
            lastError: completion.last_error || null
          })
        ),
    retryCompletion: (commandId, { nextRetryAt = null, error = '' } = {}) => {
      retryCompletion.run(nextRetryAt, String(error || '').slice(0, 500), requiredCommandId(commandId))
    },
    acknowledgeCompletion: (
      commandId
    ) => {
      deleteCompletion.run(
        requiredCommandId(
          commandId
        )
      )
    },
    close: () =>
      database.close()
  }
}

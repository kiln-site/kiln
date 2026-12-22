import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import {
  backupTargetSupportsIncremental,
  type BackupConsistency,
  type BackupMode,
  type BackupReason,
  type BackupTargetKind,
} from "@workspace/contracts"

import {
  visibleBackupsSql,
  type BackupReader,
} from "@/effect/backup-visibility"
import { Database, type DatabaseTransaction } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

// A backup is the same as another that takes the same thing the same way to
// the same places. Someone who asks for one that is already waiting to start
// is given that one, and is told of one already running before they start
// another (docs/backups.md). So is a schedule that asks Hearth for its full
// backups to a bucket; a Relay does the same for those it makes itself
// (apps/relay/src/backup-sharing.ts).

/** What a backup takes, how, and where to. */
export interface BackupWork {
  /** A volume's, or its database's; absent is live. */
  readonly consistency?: BackupConsistency
  /** Left unsaid, incremental where the target can be. */
  readonly mode?: BackupMode
  readonly relayId: string
  readonly storageIds: ReadonlyArray<string | null>
  readonly targetId: string
  readonly targetKind: BackupTargetKind
}

/** A backup waiting or running, the same as one asked for. */
export interface SameBackup {
  readonly backupId: string
  readonly createdBy: string | null
  readonly name: string
  readonly reason: BackupReason
  readonly relayId: string
  readonly scheduleName: string | null
  /** When its Relay started it; null while it waits. */
  readonly startedAt: number | null
  readonly targetId: string
  readonly targetKind: BackupTargetKind
  readonly taskId: string
}

/** Which backups waiting to start someone asking for one can be given. */
export interface WaitingView {
  readonly reader: BackupReader
  /**
   * Those that waited, as far as Hearth knew, when they asked, but whose
   * Relay hasn't said so since: it may have made them long ago. One that
   * isn't here came after, so it holds nothing older than they expect.
   */
  readonly unconfirmed: ReadonlySet<string>
}

interface SameBackupRow extends RowDataPacket {
  backup_mode: BackupMode
  batch_id: string | null
  consistency: BackupConsistency | null
  created_by: string | null
  id: string
  name: string
  reason: BackupReason
  relay_id: string
  schedule_name: string | null
  started_at: number | string | null
  /** How many of its Relay's share its stopped window. */
  stopped_together: number | string
  storage_ids: string | null
  target_id: string
  target_kind: BackupTargetKind
  task_id: string
}

const targetKey = (work: {
  readonly relayId: string
  readonly targetId: string
  readonly targetKind: BackupTargetKind
}) => JSON.stringify([work.relayId, work.targetKind, work.targetId])

const storageKey = (storageIds: ReadonlyArray<string>) =>
  [...new Set(storageIds)].sort().join(",")

// Which of them, by where their Relay has got with them. One that has begun
// and waits again, as after a Relay's restart, may keep what it took then, so
// it isn't one that waits.
const waiting = {
  sql: "task.status = 'queued' AND task.started_at IS NULL",
  values: [],
}
const running = { sql: "task.status = 'running'", values: [] }
const startedSince = (dueAt: number) => ({
  sql: `task.status IN ('queued', 'running')
        AND (task.started_at IS NULL OR task.started_at >= ?)`,
  values: [dueAt],
})

// For each asked for, the same one there is, or null. It must hold what the
// one asked for would:
//
// - Those taken before a restore or a deletion belong to it, and one being
//   deleted won't be kept, so neither is ever the same as another.
// - A Relay leaves nothing out of the backups it makes for its schedules, so
//   where the target has exclusions, those aren't.
// - Hearth's own leave out what the target's settings said as each was made,
//   which isn't kept with it, so one from before they last changed isn't.
const sameBackups = Effect.fnUntraced(function* (
  transaction: Pick<DatabaseTransaction, "queryRows">,
  asked: ReadonlyArray<BackupWork>,
  reader: BackupReader,
  which: { readonly sql: string; readonly values: ReadonlyArray<number> }
) {
  const visible = visibleBackupsSql(reader)
  const rows = yield* transaction.queryRows<SameBackupRow>(
    `SELECT backup.id, backup.relay_id, backup.target_kind, backup.target_id,
            backup.backup_mode, backup.consistency, backup.batch_id,
            backup.reason, backup.name, backup.created_by,
            (SELECT schedule.name FROM ${databaseTable("schedule")} schedule
              WHERE schedule.id = backup.schedule_id) AS schedule_name,
            (SELECT GROUP_CONCAT(COALESCE(artifact.storage_id, 'local'))
               FROM ${databaseTable("backup_artifact")} artifact
              WHERE artifact.backup_id = backup.id) AS storage_ids,
            (SELECT COUNT(*) FROM ${databaseTable("backup")} sibling
              WHERE sibling.relay_id = backup.relay_id
                AND sibling.batch_id = backup.batch_id
                AND sibling.consistency = 'stopped') AS stopped_together,
            task.id AS task_id, task.started_at
       FROM ${databaseTable("backup_task")} task
       JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
       LEFT JOIN ${databaseTable("backup_policy")} policy
         ON policy.relay_id = backup.relay_id
        AND policy.target_kind = backup.target_kind
        AND policy.target_id = backup.target_id
      WHERE task.task_kind = 'create' AND ${which.sql}
        AND backup.status IN ('queued', 'running')
        AND (((backup.reason = 'manual'
              OR (backup.reason = 'scheduled'
                AND backup.backup_mode = 'full'
                AND backup.storage_id IS NOT NULL))
            AND (policy.updated_at IS NULL
              OR policy.updated_at <= backup.created_at))
          OR (backup.reason = 'scheduled'
            AND (backup.backup_mode <> 'full' OR backup.storage_id IS NULL)
            AND COALESCE(JSON_LENGTH(policy.exclude_patterns), 0) = 0))
        AND ${visible.sql}
        AND (${asked
          .map(
            () =>
              "(backup.relay_id = ? AND backup.target_kind = ? AND backup.target_id = ?)"
          )
          .join(" OR ")})
      ORDER BY task.created_at, backup.batch_id, task.id`,
    [
      ...which.values,
      ...visible.values,
      ...asked.flatMap((work) => [
        work.relayId,
        work.targetKind,
        work.targetId,
      ]),
    ]
  )
  return asked.map((work) => {
    const mode = backupTargetSupportsIncremental(work.targetKind)
      ? (work.mode ?? "incremental")
      : "full"
    const storage = storageKey(work.storageIds.map((id) => id ?? "local"))
    return rows.filter(
      (row) =>
        targetKey(work) ===
          targetKey({
            relayId: row.relay_id,
            targetId: row.target_id,
            targetKind: row.target_kind,
          }) &&
        row.backup_mode === mode &&
        (row.consistency ?? "live") === (work.consistency ?? "live") &&
        storageKey((row.storage_ids ?? "").split(",")) === storage
    )
  })
})

// The first of each asked for's. Those one Relay takes stopped agree with
// each other because they share a stopped window, so they are found together,
// in a window that takes exactly them, or not at all. Each one's are in order
// of their windows, so all of them find the same.
const firstOfEach = (
  asked: ReadonlyArray<BackupWork>,
  same: ReadonlyArray<ReadonlyArray<SameBackupRow>>
) =>
  asked.map((work, index): SameBackup | null => {
    const window = asked.flatMap((other, position) =>
      work.consistency === "stopped" &&
      other.consistency === "stopped" &&
      other.relayId === work.relayId
        ? [same[position] ?? []]
        : []
    )
    const found = same[index]?.find(
      (row) =>
        window.length === 0 ||
        (window.length === 1
          ? Number(row.stopped_together) <= 1
          : Number(row.stopped_together) === window.length &&
            window.every((others) =>
              others.some((other) => other.batch_id === row.batch_id)
            ))
    )
    return found ? sameBackup(found) : null
  })

const sameBackup = (row: SameBackupRow): SameBackup => ({
  backupId: row.id,
  createdBy: row.created_by,
  name: row.name,
  reason: row.reason,
  relayId: row.relay_id,
  scheduleName: row.schedule_name,
  startedAt: row.started_at === null ? null : Number(row.started_at),
  targetId: row.target_id,
  targetKind: row.target_kind,
  taskId: row.task_id,
})

/** For each asked for, the same backup already waiting to start, or null. */
export const waitingBackups = Effect.fn("backups.findWaiting")(function* (
  transaction: Pick<DatabaseTransaction, "queryRows">,
  asked: ReadonlyArray<BackupWork>,
  { reader, unconfirmed }: WaitingView
) {
  const same = yield* sameBackups(transaction, asked, reader, waiting)
  return firstOfEach(
    asked,
    same.map((rows) => rows.filter(({ id }) => !unconfirmed.has(id)))
  )
})

/**
 * Every backup waiting to start, as far as Hearth knows, that is the same as
 * one of those asked for, for its Relay to be asked whether it still does.
 */
export const waitingToConfirmEffect = Effect.fn("backups.findToConfirm")(
  function* (asked: ReadonlyArray<BackupWork>, reader: BackupReader) {
    const reads = yield* queries("backup_waiting_select")
    const same = yield* sameBackups(reads, asked, reader, waiting)
    return same.flat().map(sameBackup)
  }
)

/**
 * For each a schedule's step is due to take, the same backup already waiting,
 * or started since the step was due, or null. Its Relay checks the answer
 * against its own journal, so what Hearth last knew will do here.
 */
export const backupsSinceDue = Effect.fn("backups.findSinceDue")(function* (
  transaction: Pick<DatabaseTransaction, "queryRows">,
  asked: ReadonlyArray<BackupWork>,
  dueAt: number
) {
  const everyBackup = { allowedScopes: [], appScopes: [], isAdmin: true }
  return firstOfEach(
    asked,
    yield* sameBackups(transaction, asked, everyBackup, startedSince(dueAt))
  )
})

/** The same backups as those asked for that are being made now. */
export const runningBackupsEffect = Effect.fn("backups.findRunning")(function* (
  asked: ReadonlyArray<BackupWork>,
  reader: BackupReader
) {
  const reads = yield* queries("backup_running_select")
  const same = yield* sameBackups(reads, asked, reader, running)
  return firstOfEach(asked, same).filter((backup) => backup !== null)
})

// Reads outside a transaction, under one name.
const queries = (operation: string) =>
  Effect.map(Database, (database): Pick<DatabaseTransaction, "queryRows"> => ({
    queryRows: (sql, values) => database.queryRows(operation, sql, values),
  }))

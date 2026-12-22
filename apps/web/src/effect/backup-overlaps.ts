import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import {
  backupTargetSupportsIncremental,
  type BackupConsistency,
  type BackupMode,
  type BackupReason,
  type BackupTargetKind,
} from "@workspace/contracts"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

// A backup is the same as another that takes the same thing the same way to
// the same places. Someone who asks for one that is already waiting to start
// is given that one, and is told of one already running before they start
// another (docs/backups.md). A Relay does the same for its schedules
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
}

const targetKey = (work: {
  readonly relayId: string
  readonly targetId: string
  readonly targetKind: BackupTargetKind
}) => JSON.stringify([work.relayId, work.targetKind, work.targetId])

const storageKey = (storageIds: ReadonlyArray<string>) =>
  [...new Set(storageIds)].sort().join(",")

// For each asked for, the same ones there are. Those taken before a restore
// or a deletion belong to it, so they are never the same as another. A Relay
// leaves nothing out of the backups it makes for its schedules, so where the
// target has exclusions only the full ones Hearth sends to a bucket are.
const sameBackups = Effect.fnUntraced(function* (
  transaction: Pick<DatabaseTransaction, "queryRows">,
  asked: ReadonlyArray<BackupWork>,
  status: "queued" | "running"
) {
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
            task.started_at
       FROM ${databaseTable("backup_task")} task
       JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
       LEFT JOIN ${databaseTable("backup_policy")} policy
         ON policy.relay_id = backup.relay_id
        AND policy.target_kind = backup.target_kind
        AND policy.target_id = backup.target_id
      WHERE task.task_kind = 'create' AND task.status = ?
        AND (backup.reason = 'manual'
          OR (backup.reason = 'scheduled'
            AND (COALESCE(JSON_LENGTH(policy.exclude_patterns), 0) = 0
              OR (backup.backup_mode = 'full'
                AND backup.storage_id IS NOT NULL))))
        AND (${asked
          .map(
            () =>
              "(backup.relay_id = ? AND backup.target_kind = ? AND backup.target_id = ?)"
          )
          .join(" OR ")})
      ORDER BY task.created_at, task.id`,
    [
      status,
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
})

/**
 * For each asked for, the same backup already waiting to start, or null.
 *
 * Those one Relay takes stopped agree with each other because they share a
 * stopped window, so they are found together, in a window that takes exactly
 * them, or not at all.
 */
export const waitingBackups = Effect.fn("backups.findWaiting")(function* (
  transaction: Pick<DatabaseTransaction, "queryRows">,
  asked: ReadonlyArray<BackupWork>
) {
  const same = yield* sameBackups(transaction, asked, "queued")
  return asked.map((work, index): SameBackup | null => {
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
})

/** The same backups as those asked for that are being made now. */
export const runningBackupsEffect = Effect.fn("backups.findRunning")(function* (
  asked: ReadonlyArray<BackupWork>
) {
  const database = yield* Database
  const same = yield* sameBackups(
    {
      queryRows: (sql, values) =>
        database.queryRows("backup_running_select", sql, values),
    },
    asked,
    "running"
  )
  return same.flat().map(sameBackup)
})

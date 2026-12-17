import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import type { BackupTargetKind } from "@workspace/contracts"

import { Database, type DatabaseTransaction } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

import {
  limits,
  mergeTags,
  resolveLimits,
  targetTagLimits,
  type LimitRow,
  type TagLimitRow,
} from "@/effect/backup-limits"
import type { BackupLimits } from "@/lib/backup-limits"

const DAY_MS = 24 * 60 * 60_000

interface Target {
  relay_id: string
  target_id: string
  target_kind: BackupTargetKind
}

interface KeptBackupRow extends RowDataPacket {
  bytes: number | string | null
  created_at: number | string
  id: string
}

/** Relays that some schedule backs something up on. */
export const scheduledBackupRelayIdsEffect = Effect.fn(
  "backups.scheduledBackupRelays"
)(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<{ relay_id: string } & RowDataPacket>(
    "backup_retention_relays",
    `SELECT DISTINCT target.relay_id
       FROM ${databaseTable("schedule_target")} target
       JOIN ${databaseTable("schedule")} schedule
         ON schedule.id = target.schedule_id AND schedule.deleted_at IS NULL
       JOIN ${databaseTable("schedule_action")} action
         ON action.schedule_id = schedule.id AND action.action_type = 'backup'`
  )
  return rows.map((row) => row.relay_id)
})

// A scheduled backup can arrive without a policy row. Include targets with
// a rule on the resource or on an individual backup, even in that case.
export const expiredBackupsEffect = Effect.fn("backups.expired")(function* (
  now: number
) {
  const db = yield* Database
  const targets = yield* db.queryRows<RowDataPacket & Target>(
    "backup_retention_targets",
    `SELECT relay_id,target_kind,target_id FROM ${databaseTable("backup_policy")}
      WHERE COALESCE(quantity_limit,size_limit_bytes,retention_days,
        admin_quantity_limit,admin_size_limit_bytes,admin_retention_days) IS NOT NULL
      UNION
      SELECT b.relay_id,b.target_kind,b.target_id FROM ${databaseTable("backup")} b
      JOIN ${databaseTable("tag_member")} m ON m.subject_id=b.target_id
      JOIN ${databaseTable("backup_tag_retention")} r ON r.tag_id=m.tag_id
      WHERE b.target_kind IN ('instance','database') AND b.status='available'
      UNION
      SELECT b.relay_id,b.target_kind,b.target_id FROM ${databaseTable("backup")} b
      JOIN ${databaseTable("tag_member")} m ON m.subject_id=b.id
      JOIN ${databaseTable("backup_tag_retention")} r ON r.tag_id=m.tag_id
      WHERE b.status='available'`
  )
  const expired: Array<{
    backupId: string
    relayId: string
    createdAt: number
  }> = []
  for (const target of targets) {
    const rows = yield* expiredForTarget(target, now)
    for (const row of rows)
      expired.push({
        backupId: row.id,
        relayId: target.relay_id,
        createdAt: Number(row.created_at),
      })
  }
  return expired.sort((a, b) => a.createdAt - b.createdAt)
})

// A sweep can wait behind a restore or tag edit. Recompute age, rank and
// cumulative size against the latest rules before reserving a deletion.
export const stillExpired = Effect.fnUntraced(function* (
  tx: DatabaseTransaction,
  backup: Target & { id: string },
  now: number
) {
  const expired = yield* expiredForTarget(backup, now, tx)
  return expired.some((row) => row.id === backup.id)
})

const expiredForTarget = Effect.fnUntraced(function* (
  target: Target,
  now: number,
  tx?: DatabaseTransaction
) {
  // Only a deletion needs a consistent, locked view. The initial sweep
  // discovers candidates and never acts on those reads alone.
  const db = yield* Database
  const queryRows: DatabaseTransaction["queryRows"] =
    tx?.queryRows ??
    ((sql, values) => db.queryRows("backup_retention_backups", sql, values))
  const key = [target.relay_id, target.target_kind, target.target_id]
  const suffix = tx ? " LOCK IN SHARE MODE" : ""
  const [policy] = yield* queryRows<LimitRow>(
    `SELECT * FROM ${databaseTable("backup_policy")}
     WHERE relay_id=? AND target_kind=? AND target_id=?` + suffix,
    key
  )
  const base = limits(policy)
  const tags = yield* targetTagLimits(target.target_kind, target.target_id, tx)
  const rows = yield* queryRows<KeptBackupRow & TagLimitRow>(
    `SELECT b.id,b.bytes,b.created_at,r.* FROM ${databaseTable("backup")} b
     LEFT JOIN ${databaseTable("tag_member")} m ON m.subject_id=b.id
     LEFT JOIN ${databaseTable("backup_tag_retention")} r ON r.tag_id=m.tag_id
     WHERE b.relay_id=? AND b.target_kind=? AND b.target_id=?
       AND b.status='available' AND b.reason <> 'final_delete'
     ORDER BY b.created_at DESC,b.id DESC` + suffix,
    key
  )

  // Every backup counts exactly once, however many tags match. A direct tag
  // changes that backup's limits only. Always keep the newest on each target.
  const expired: KeptBackupRow[] = []
  let total = 0
  let count = 0
  for (let i = 0; i < rows.length;) {
    const backup = rows[i]!
    let matching = tags
    do {
      const row = rows[i++]!
      if (row.tag_id) matching = mergeTags(matching, row)
    } while (rows[i]?.id === backup.id)
    total += Number(backup.bytes ?? 0)
    if (++count === 1) continue
    const age = (now - Number(backup.created_at)) / DAY_MS
    const resolved = resolveLimits(base, matching)
    if (
      pastCeiling(resolved, count, total, age) ||
      ((matching.minimumDays === null || age > matching.minimumDays) &&
        exceeds(
          count,
          total,
          age,
          resolved.quantityLimit,
          resolved.sizeLimitBytes,
          resolved.retentionDays
        ))
    )
      expired.push(backup)
  }
  return expired
})

function pastCeiling(
  policy: BackupLimits,
  count: number,
  total: number,
  age: number
) {
  return exceeds(
    count,
    total,
    age,
    policy.adminQuantityLimit,
    policy.adminSizeLimitBytes,
    policy.adminRetentionDays
  )
}

function exceeds(
  count: number,
  total: number,
  age: number,
  quantity: number | null,
  bytes: number | null,
  days: number | null
) {
  return (
    (quantity !== null && count > quantity) ||
    (bytes !== null && total > bytes) ||
    (days !== null && age > days)
  )
}

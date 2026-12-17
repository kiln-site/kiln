import type { BackupTargetKind } from "@workspace/contracts"
import { Clock, Effect } from "effect"

import type { DatabaseTransaction } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

/**
 * What a change can make Hearth send again: the schedules backing up one
 * target, every schedule backing up to one destination, or all that back up.
 */
export type ScheduleInvalidationScope =
  | { everyBackup: true }
  | { tagId: string }
  | { subjectIds: readonly string[] }
  | { storageId: string }
  | {
      backupOnly?: boolean
      relayId: string
      // An App is no backup target, and a schedule still names one.
      target: { id: string; kind: BackupTargetKind | "app" }
    }

/**
 * Marks the schedules a change affects as owed to their Relays, in the
 * change's own transaction: whether their backups may run, where to, and
 * with what credentials depends on it (`scheduledBackupAdmissionEffect`).
 * Each gets a newer generation, so whatever was sent before is superseded,
 * and is sent again by `deliverPendingSchedules` or the sweep, however the
 * change's work after its commit goes.
 */
export const invalidateScheduleDeploymentsEffect = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  scope: ScheduleInvalidationScope
) {
  const now = yield* Clock.currentTimeMillis
  // Explicit schedules also inherit limits when the target gains a tag.
  if ("tagId" in scope || "subjectIds" in scope) {
    const values = "tagId" in scope ? [scope.tagId] : scope.subjectIds
    if (!values.length) return
    const subjects =
      "tagId" in scope
        ? `SELECT subject_id FROM ${databaseTable("tag_member")} WHERE tag_id=?`
        : values.map(() => "?").join(",")
    yield* transaction.execute(
      `UPDATE ${databaseTable("schedule_deployment")} d
       JOIN ${databaseTable("schedule_target")} t ON t.schedule_id=d.schedule_id AND t.relay_id=d.relay_id
       JOIN ${databaseTable("schedule_action")} a ON a.schedule_id=d.schedule_id AND a.action_type='backup'
       SET d.status='pending', d.desired_generation=d.desired_generation+1, d.updated_at=?
       WHERE t.target_kind IN ('instance','database') AND t.target_id IN (${subjects})`,
      [now, ...values]
    )
    return
  }
  if ("everyBackup" in scope) {
    yield* transaction.execute(
      `UPDATE ${databaseTable("schedule_deployment")} deployment
          SET deployment.status = 'pending',
              deployment.desired_generation = deployment.desired_generation + 1,
              deployment.updated_at = ?
        WHERE EXISTS (
          SELECT 1 FROM ${databaseTable("schedule_action")} action
           WHERE action.schedule_id = deployment.schedule_id
             AND action.action_type = 'backup'
        )`,
      [now]
    )
    return
  }
  if ("storageId" in scope) {
    yield* transaction.execute(
      `UPDATE ${databaseTable("schedule_deployment")} deployment
           JOIN ${databaseTable("schedule_action")} action
             ON action.schedule_id = deployment.schedule_id
            SET deployment.status = 'pending',
                deployment.desired_generation = deployment.desired_generation + 1,
                deployment.updated_at = ?
          WHERE action.action_type = 'backup'
            AND JSON_UNQUOTE(
                  JSON_EXTRACT(action.action_config, '$.destination.storageId')
                ) = ?`,
      [now, scope.storageId]
    )
    return
  }
  // A volume is no App's, and any App on its Relay may be backed up with
  // it: every App's backup schedules there are sent again, and those that
  // name the volume itself.
  const backupOnly = scope.backupOnly || scope.target.kind === "volume"
  const [kinds, ids]: [string, ReadonlyArray<string>] =
    scope.target.kind === "platform"
      ? [
          "target.target_kind = 'relay' AND target.target_id = ?",
          [scope.relayId],
        ]
      : scope.target.kind === "volume"
        ? [
            `(target.target_kind = 'app'
              OR (target.target_kind = 'volume' AND target.target_id = ?))`,
            [scope.target.id],
          ]
        : [
            "target.target_kind = ? AND target.target_id = ?",
            [scope.target.kind, scope.target.id],
          ]
  yield* transaction.execute(
    `UPDATE ${databaseTable("schedule_deployment")} deployment
         JOIN ${databaseTable("schedule_target")} target
           ON target.schedule_id = deployment.schedule_id
          AND target.relay_id = deployment.relay_id
          SET deployment.status = 'pending',
              deployment.desired_generation = deployment.desired_generation + 1,
              deployment.updated_at = ?
        WHERE target.relay_id = ? AND ${kinds}
          ${
            backupOnly
              ? `AND EXISTS (
            SELECT 1 FROM ${databaseTable("schedule_action")} action
             WHERE action.schedule_id = deployment.schedule_id
               AND action.action_type = 'backup'
          )`
              : ""
          }`,
    [now, scope.relayId, ...ids]
  )
})

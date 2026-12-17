import { invalidateScheduleDeploymentsEffect } from "@/effect/schedule-invalidation"
import { requestBackupRetention } from "@/lib/backup-maintenance.server"
import { deliverPendingSchedules } from "./schedule-deployment.server"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { Effect } from "effect"
import { limits, type TagLimitRow } from "@/effect/backup-limits"
import type { BackupLimits } from "@/lib/backup-limits"
import { Database } from "@/effect/database"
import { databaseTable as t } from "@/lib/database-config"
import { exclusive } from "@/operations/lanes"
import { operation, platformAdministrator } from "@/operations/operation"
import { invalidTag, tagKey } from "./tag-membership.server"

export const listTagRetention = Effect.fn("Backups.tagRetention")(function* () {
  const db = yield* Database
  const rows = yield* db.queryRows<TagLimitRow>(
    "backup_tag_retention",
    `SELECT * FROM ${t("backup_tag_retention")}`
  )
  return Object.fromEntries(
    rows.map((row) => [
      row.tag_id,
      { ...limits(row), minimumDays: row.minimum_days },
    ])
  )
})

export const setTagRetention = operation<{
  id: string
  policy: BackupLimits
}>()({
  name: "backup.tagRetention",
  doing: "Updating backup retention",
  authorize: ({ user }) => platformAdministrator(user),
  locks: ({ input }) => [exclusive(tagKey(input.id))],
  run: ({ input: { id, policy } }) =>
    Effect.gen(function* () {
      const db = yield* Database
      yield* db.transaction("backup.setTagRetention", (tx) =>
        Effect.gen(function* () {
          yield* invalidateScheduleDeploymentsEffect(tx, { tagId: id })
          if (Object.values(policy).every((value) => value === null)) {
            yield* tx.execute(
              `DELETE FROM ${t("backup_tag_retention")} WHERE tag_id=?`,
              [id]
            )
            return
          }
          const [tag] = yield* tx.queryRows(
            `SELECT id FROM ${t("tag")} WHERE id=?`,
            [id]
          )
          if (!tag) return yield* invalidTag("This tag no longer exists.")
          yield* tx.execute(
            `INSERT INTO ${t("backup_tag_retention")}
            (tag_id,retention_days,quantity_limit,size_limit_bytes,
             admin_retention_days,admin_quantity_limit,admin_size_limit_bytes)
            VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE
              minimum_days=NULL,retention_days=VALUES(retention_days),
              quantity_limit=VALUES(quantity_limit),size_limit_bytes=VALUES(size_limit_bytes),
              admin_retention_days=VALUES(admin_retention_days),
              admin_quantity_limit=VALUES(admin_quantity_limit),
              admin_size_limit_bytes=VALUES(admin_size_limit_bytes)`,
            [
              id,
              policy.retentionDays,
              policy.quantityLimit,
              policy.sizeLimitBytes,
              policy.adminRetentionDays,
              policy.adminQuantityLimit,
              policy.adminSizeLimitBytes,
            ]
          )
        })
      )
    }),
  publish: () => {
    requestBackupRetention()
    deliverPendingSchedules()
    publishRealtimeChange({
      audience: { kind: "authenticated" },
      topics: ["backup-settings"],
      type: "hearth.invalidate",
    })
  },
  audit: ({ input }) => ({ kind: "tag", id: input.id }),
})

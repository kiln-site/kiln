import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { Database } from "@/effect/database"
import { databaseTable as t } from "@/lib/database-config"
import { exclusive } from "@/operations/lanes"
import { operation, platformAdministrator } from "@/operations/operation"
import { invalidTag, tagKey } from "./tag-membership.server"

export const listTagRetention = Effect.fn("Backups.tagRetention")(function* () {
  const db = yield* Database
  const rows = yield* db.queryRows<
    RowDataPacket & { tag_id: string; retention_days: number }
  >(
    "backup_tag_retention",
    `SELECT tag_id,retention_days FROM ${t("backup_tag_retention")}`
  )
  return Object.fromEntries(rows.map((row) => [row.tag_id, row.retention_days]))
})

export const setTagRetention = operation<{ id: string; days: number | null }>()(
  {
    name: "backup.tagRetention",
    doing: "Updating backup retention",
    authorize: ({ user }) => platformAdministrator(user),
    locks: ({ input }) => [exclusive(tagKey(input.id))],
    run: ({ input: { id, days } }) =>
      Effect.gen(function* () {
        const db = yield* Database
        if (days === null) {
          yield* db.execute(
            "backup.clearTagRetention",
            `DELETE FROM ${t("backup_tag_retention")} WHERE tag_id=?`,
            [id]
          )
          return
        }
        const [tag] = yield* db.queryRows(
          "backup.retentionTag",
          `SELECT id FROM ${t("tag")} WHERE id=?`,
          [id]
        )
        if (!tag) return yield* invalidTag("This tag no longer exists.")
        yield* db.execute(
          "backup.setTagRetention",
          `INSERT INTO ${t("backup_tag_retention")} (tag_id,retention_days) VALUES (?,?) ON DUPLICATE KEY UPDATE retention_days=VALUES(retention_days)`,
          [id, days]
        )
      }),
    publish: () =>
      publishRealtimeChange({
        audience: { kind: "platform-admins" },
        topics: ["backup-settings"],
        type: "hearth.invalidate",
      }),
    audit: ({ input }) => ({ kind: "tag", id: input.id }),
  }
)

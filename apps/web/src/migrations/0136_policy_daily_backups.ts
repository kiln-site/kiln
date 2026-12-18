import { defaultTagSchedulesSettingId } from "./0130_default_tag_schedules"
import { seedPolicy } from "./0132_security_policies"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t } from "@/lib/database-config"

// An example, off until an administrator turns it on: every new instance
// starts with Kiln's backup:daily tag, so it's backed up from day one.
export const dailyBackupPolicy = (tagId: string) => ({
  id: "26f0e020-ca56-4c48-aae4-79abeef6aa22",
  revision: 1,
  enabled: false,
  name: "Back up new instances daily",
  target: "all",
  subject: "",
  deletion: null,
  move: null,
  access: null,
  finalBackup: false,
  preventDelete: false,
  cliHours: null,
  defaultTags: [tagId],
})

// Where Kiln has already added its tag schedules, give the example the
// backup:daily tag Kiln made: the one its own schedule follows, not another
// of that name. Elsewhere Kiln adds it with the tag (`addDefaultTagSchedules`).
export const policyDailyBackups: Migration = {
  id: 136,
  name: "policy_daily_backups",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [marker] = yield* sql.unsafe<{ ids: string | null }>(
      `SELECT JSON_EXTRACT(setting_value,'$.scheduleIds') AS ids FROM ${t("setting")} WHERE id=?`,
      [defaultTagSchedulesSettingId]
    )
    const parsed: unknown =
      typeof marker?.ids === "string" ? JSON.parse(marker.ids) : marker?.ids
    const scheduleIds = Array.isArray(parsed)
      ? parsed.filter((id) => typeof id === "string")
      : []
    if (!scheduleIds.length) return
    const [tag] = yield* sql.unsafe<{ id: string }>(
      `SELECT g.id FROM ${t("tag")} g JOIN ${t("schedule_tag")} s ON s.tag_id=g.id
        WHERE g.name='backup:daily' AND s.schedule_id IN (${scheduleIds.map(() => "?").join(",")})
        LIMIT 1`,
      scheduleIds
    )
    if (tag) yield* seedPolicy({ ...dailyBackupPolicy(tag.id), exclude: [] })
  }),
}

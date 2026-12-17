import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// Every installation, new or existing, gets Kiln's tag schedules once: tags
// such as backup:daily, each with a schedule that follows it. Hearth makes
// them once there's an administrator to own them, then clears the mark, so
// deleting one sticks (see `seedDefaultTagSchedules`).
export const defaultTagSchedulesSettingId =
  "4f0c8a6e-2b7d-4e51-9a3c-8d1f6b2e7c90"
export const defaultTagSchedulesSettingKey = "kiln.schedules.default-tags"

export const defaultTagSchedules: Migration = {
  id: 130,
  name: "default_tag_schedules",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const now = yield* Clock.currentTimeMillis
    yield* sql`
      INSERT INTO ${sql(databaseTableName("setting"))}
        (id, user_id, setting_key, setting_value, created_at, updated_at)
      VALUES (${defaultTagSchedulesSettingId}, NULL,
              ${defaultTagSchedulesSettingKey},
              ${JSON.stringify({ state: "pending" })}, ${now}, ${now})
      ON DUPLICATE KEY UPDATE id = id
    `
  }),
}

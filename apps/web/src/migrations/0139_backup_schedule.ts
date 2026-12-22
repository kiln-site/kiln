import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Which schedule took a backup. Null for one nobody scheduled, and for a
// scheduled one from before this was kept.
export const backupSchedule: Migration = {
  id: 139,
  name: "backup_schedule",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("backup")} AND column_name='schedule_id'`
    if (!column)
      yield* sql.unsafe(
        `ALTER TABLE ${databaseTable("backup")} ADD COLUMN schedule_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL`
      )
  }),
}

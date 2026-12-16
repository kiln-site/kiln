import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTable as t, databaseTableName } from "@/lib/database-config"

export const hearthSchedules: Migration = {
  id: 127,
  name: "hearth_schedules",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Action kinds are validated together with their payload by the contract.
    yield* sql.unsafe(
      `ALTER TABLE ${t("schedule_action")} MODIFY action_type VARCHAR(48) NOT NULL`
    )
    // A coordinated occurrence belongs to Hearth, independent of any Relay.
    yield* sql.unsafe(
      `ALTER TABLE ${t("schedule_run")} MODIFY relay_id CHAR(12) CHARACTER SET ascii COLLATE ascii_bin NULL`
    )
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("schedule")} AND column_name='hearth_next_run_at'`
    if (!column)
      yield* sql.unsafe(`ALTER TABLE ${t("schedule")}
      ADD COLUMN hearth_next_run_at BIGINT NULL, ADD INDEX (hearth_next_run_at)`)
  }),
}

import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

export const fixedAppValues: Migration = {
  id: 120,
  name: "fixed_app_values",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("value_link")} AND column_name='fixed_value'`
    if (!column)
      yield* sql.unsafe(
        `ALTER TABLE ${databaseTable("value_link")} ADD COLUMN fixed_value text NULL`
      )
  }),
}

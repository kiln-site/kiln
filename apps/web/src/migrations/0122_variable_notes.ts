import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

export const variableNotes: Migration = {
  id: 122,
  name: "variable_notes",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const table = databaseTableName("shared_variable")
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${table} AND column_name='notes'`
    if (!column)
      yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN notes TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL`
  }),
}

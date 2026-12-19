import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

export const relayRoutes: Migration = {
  id: 138,
  name: "relay_routes",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("relay")} AND column_name='control_routes'`
    if (!column)
      yield* sql.unsafe(
        `ALTER TABLE ${databaseTable("relay")} ADD COLUMN control_routes json NULL`
      )
  }),
}

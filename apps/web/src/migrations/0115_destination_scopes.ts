import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Existing trust is for one Relay only. Leave pre-gateway connections unbound.
export const destinationScopes: Migration = {
  id: 115,
  name: "destination_scopes",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const table = databaseTable("app_destination")
    const [old] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("app_destination")} AND column_name='relay_id'`
    if (old)
      yield* sql.unsafe(
        `ALTER TABLE ${table} CHANGE COLUMN relay_id relay_scope TEXT CHARACTER SET ascii COLLATE ascii_bin NULL`
      )
    yield* sql.unsafe(
      `UPDATE ${table} SET relay_scope=JSON_ARRAY(relay_scope) WHERE relay_scope REGEXP '^[0-9a-f]{12}$'`
    )
  }),
}

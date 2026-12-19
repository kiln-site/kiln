import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Existing pairings keep both directions, in their original order.
export const relayControlFallback: Migration = {
  id: 137,
  name: "relay_control_fallback",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("relay")} AND column_name='control_fallback'`
    if (!column)
      yield* sql.unsafe(
        `ALTER TABLE ${databaseTable("relay")} ADD COLUMN control_fallback boolean NOT NULL DEFAULT TRUE`
      )
  }),
}

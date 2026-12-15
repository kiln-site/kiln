import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// A reservation lasts as long as the App, even when the saved key is
// forgotten or the App stops following its Brick. Concurrent installs
// contend on the same index even across groups, owners and Relays.
export const appDestinationResource: Migration = {
  id: 111,
  name: "app_destination_resource",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [present] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ${databaseTableName("app")}
        AND column_name = 'destination_resource'`
    if (!present)
      yield* sql.unsafe(`ALTER TABLE ${databaseTable("app")}
        ADD COLUMN destination_resource char(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
        ADD UNIQUE KEY (destination_resource)`)
  }),
}

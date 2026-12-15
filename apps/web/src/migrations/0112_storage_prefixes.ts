import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Existing hashes reserve the root. A new reservation can append a slash
// and up to 256 ASCII characters. Keep the unique index in place.
export const storagePrefixes: Migration = {
  id: 112,
  name: "storage_prefixes",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [added] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("app")} AND column_name='gateway_storage_id'`
    if (!added)
      yield* sql.unsafe(`ALTER TABLE ${databaseTable("app")}
      MODIFY destination_resource varchar(321) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD COLUMN gateway_storage_id char(12) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD INDEX (gateway_storage_id)`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("storage_bucket")} (
      id char(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY
    )`)
  }),
}

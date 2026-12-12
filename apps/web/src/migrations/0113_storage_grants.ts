import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

export const storageGrants: Migration = {
  id: 113,
  name: "storage_grants",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [secret] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("app")} AND column_name='gateway_secret'`
    if (!secret)
      yield* sql.unsafe(
        `ALTER TABLE ${databaseTable("app")} ADD COLUMN gateway_secret text NULL`
      )
    const [bound] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("app_destination")} AND column_name='relay_id'`
    if (!bound)
      yield* sql.unsafe(`ALTER TABLE ${databaseTable("app_destination")}
      ADD COLUMN relay_id char(12) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD COLUMN resource_root varchar(321) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD COLUMN enabled tinyint NOT NULL DEFAULT 1`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("storage_revision")} (
      relay_id char(12) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      revision bigint unsigned NOT NULL,
      acknowledged bigint unsigned NOT NULL DEFAULT 0
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("storage_retired")} (
      resource varchar(321) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      relay_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      revision bigint unsigned NOT NULL
    )`)
  }),
}

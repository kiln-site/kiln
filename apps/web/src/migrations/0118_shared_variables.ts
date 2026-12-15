import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

export const sharedVariables: Migration = {
  id: 118,
  name: "shared_variables",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("shared_variable")} (
     id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
     scope_kind enum('personal','group','relay') NOT NULL,
     scope_id varchar(64) COLLATE utf8mb4_bin NOT NULL,
     name varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
     ciphertext text NOT NULL,
     updated_at bigint unsigned NOT NULL,
     UNIQUE KEY (scope_kind,scope_id,name)
   )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("value_link")} (
     app_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
     name varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
     source_id varchar(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
     field varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
     installed boolean NOT NULL,
     updated_at bigint unsigned NOT NULL,
     PRIMARY KEY (app_id,name),
     KEY (source_id)
   )`)
  }),
}

import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

// Logins for private container registries, their passwords encrypted, the
// Relays whose Apps may use each, and which ones each App uses: at most one
// for each registry.
export const registryLogins: Migration = {
  id: 142,
  name: "registry_logins",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("registry_login")} (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name varchar(100) NOT NULL,
      registry varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      username varchar(255) NOT NULL,
      password_ciphertext mediumtext NOT NULL,
      all_relays tinyint(1) NOT NULL,
      created_by varchar(64) COLLATE utf8mb4_bin NOT NULL,
      created_at bigint unsigned NOT NULL,
      updated_at bigint unsigned NOT NULL,
      PRIMARY KEY (id)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("registry_login_relay")} (
      login_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      relay_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY (login_id, relay_id),
      KEY (relay_id)
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("app_registry_login")} (
      app_id char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      registry varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      login_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY (app_id, registry),
      KEY (login_id)
    )`)
  }),
}

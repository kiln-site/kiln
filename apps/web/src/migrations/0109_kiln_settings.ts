import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// Kiln's settings, saved from its Settings page (docs/kiln-settings.md):
// one row a setting, named by its environment variable, for Hearth
// (`hearth`), every Relay (`relays`) or one Relay (`relay:<id>`). A saved
// value takes precedence over the variable. A secret's value is encrypted
// with Hearth's keyring. `kiln_setting_seed` records that Hearth copied its
// environment in, once, on its first start with the table. Safe to run again.
export const kilnSettings: Migration = {
  id: 109,
  name: "kiln_settings",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS \`${databaseTableName("kiln_setting")}\` (
  \`scope\` varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`name\` varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`value\` text NOT NULL,
  \`secret\` tinyint(1) NOT NULL DEFAULT '0',
  \`updated_by\` varchar(36) DEFAULT NULL,
  \`updated_at\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`scope\`,\`name\`)
)`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS \`${databaseTableName("kiln_setting_seed")}\` (
  \`scope\` varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`seeded_at\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`scope\`)
)`)
  }),
}

import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// Kiln's settings, one row for each the installation has a value for: the
// variable it's read as, and its value, encrypted for a secret and null for
// one cleared back to its default. Hearth adds a row for a setting its
// environment has and the table doesn't, as it starts.
//
// Beside them, where each Relay stands with the settings, as it last
// answered: the ones its own container sets otherwise, and the ones it runs
// with another value of until it restarts. Safe to run again.
export const installationSettings: Migration = {
  id: 109,
  name: "installation_settings",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS \`${databaseTableName("installation_setting")}\` (
  \`name\` varchar(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`value\` text NULL,
  \`updated_at\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`name\`)
)`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS \`${databaseTableName("relay_setting")}\` (
  \`relay_id\` char(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`answer\` json NOT NULL,
  \`updated_at\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`relay_id\`),
  CONSTRAINT \`${databaseTableName("relay_setting")}_relay_fk\` FOREIGN KEY (\`relay_id\`) REFERENCES \`${databaseTableName("relay")}\` (\`id\`) ON DELETE CASCADE
)`)
  }),
}

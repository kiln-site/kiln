import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// Kiln's settings, one row for each the installation has a value for: the
// environment variable it's read as, and its value, encrypted for a secret
// and null for one cleared back to its default. A setting with no row yet
// takes its value from Hearth's environment the next time Hearth starts.
//
// Beside them, where each Relay stands with the settings, as it last
// answered: the ones its own container sets otherwise, and the ones it runs
// with another value of until it restarts. Like favorites, the rows have no
// foreign keys. Safe to run again.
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
  \`relay_id\` char(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`state\` json NOT NULL,
  \`updated_at\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`relay_id\`)
)`)
  }),
}

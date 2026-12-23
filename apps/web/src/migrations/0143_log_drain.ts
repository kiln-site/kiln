import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

// Where the installation's logs are kept: one row, or none without a log
// drain. The whole of it is encrypted, as it holds credentials.
export const logDrain: Migration = {
  id: 143,
  name: "log_drain",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("log_drain")} (
      id tinyint unsigned NOT NULL,
      config_ciphertext text NOT NULL,
      updated_at bigint unsigned NOT NULL,
      PRIMARY KEY (id)
    )`)
  }),
}

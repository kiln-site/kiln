import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// What an App keeps of the Kiln file it follows, beside its configuration:
// where the file is in its repository, the commit its settings were last
// read at, and which of its settings the file set, so those are held
// against a change by hand and taken away when the file no longer says
// them. It names settings and holds no value of one, so it is kept as it
// is written. An App that follows none has none. Safe to run again.
export const appKilnFile: Migration = {
  id: 105,
  name: "app_kiln_file",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const table = databaseTableName("app")
    const [found] = yield* sql<{ name: string }>`
      SELECT column_name AS name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ${table}
         AND column_name = 'kiln_file'
    `
    if (!found) {
      yield* sql.unsafe(
        `ALTER TABLE \`${table}\` ADD COLUMN \`kiln_file\` text DEFAULT NULL`
      )
    }
  }),
}

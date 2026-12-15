import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// A poll after a restart still needs to distinguish a push from the head
// the App was created with. Existing sources keep their polling behavior.
export const appSourceBaseline: Migration = {
  id: 117,
  name: "app_source_baseline",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const table = databaseTableName("app_github_source")
    const [found] = yield* sql`
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ${table}
         AND column_name = 'baseline_commit'
    `
    if (!found) {
      yield* sql`ALTER TABLE ${sql(table)}
        ADD COLUMN baseline_commit char(40) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL`
    }
  }),
}

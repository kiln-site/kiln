import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

export const appVariables: Migration = {
  id: 119,
  name: "app_variables",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`ALTER TABLE ${databaseTable("shared_variable")}
      MODIFY scope_kind enum('personal','group','relay','app') NOT NULL`)
  }),
}

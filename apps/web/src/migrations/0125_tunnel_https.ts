import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

export const tunnelHttps: Migration = {
  id: 125,
  name: "tunnel_https",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("tunnel")} AND column_name='https_root'`
    if (!column) {
      yield* sql.unsafe(`ALTER TABLE ${databaseTable("tunnel")}
        ADD COLUMN https_root TEXT NULL,
        ADD COLUMN https_issuer_ciphertext TEXT NULL`)
    }
  }),
}

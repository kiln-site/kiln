import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t, databaseTableName } from "@/lib/database-config"

// Only the original reservation can name a creator. Never infer one from
// ownership or later requests, even if they carry the same idempotency key.
export const cliCreators: Migration = {
  id: 133,
  name: "cli_creators",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("instance_id")} AND column_name='creator_credential_id'`
    if (!column)
      yield* sql.unsafe(
        `ALTER TABLE ${t("instance_id")} ADD COLUMN creator_credential_id char(36) CHARACTER SET ascii COLLATE ascii_bin NULL, ADD KEY (creator_credential_id,created_at)`
      )
  }),
}

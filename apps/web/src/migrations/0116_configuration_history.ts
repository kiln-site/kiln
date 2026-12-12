import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

// A stream per independently writable section. The section's operation
// lane serializes writers. An unfinished change is never a restore point.
export const configurationHistory: Migration = {
  id: 116,
  name: "configuration_history",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("configuration_revision")} (
      target_id varchar(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      target_kind varchar(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      relay_id varchar(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      section varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      version int unsigned NOT NULL,
      operation_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      actor_id varchar(191) COLLATE utf8mb4_bin NOT NULL,
      source varchar(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      occurred_at bigint NOT NULL,
      restored_from int unsigned NULL,
      checkpoint_name varchar(80) NULL,
      changes json NOT NULL,
      snapshot json NULL,
      confirmed tinyint NOT NULL DEFAULT 0,
      PRIMARY KEY (target_id, target_kind, relay_id, section, version),
      UNIQUE KEY (operation_id)
    ) DEFAULT CHARACTER SET utf8mb4`)
  }),
}

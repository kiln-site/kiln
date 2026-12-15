import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t, databaseTableName } from "@/lib/database-config"

export const tagTargets: Migration = {
  id: 124,
  name: "tag_targets",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${t("backup_tag_retention")} (
      tag_id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      retention_days int unsigned NOT NULL,
      FOREIGN KEY (tag_id) REFERENCES ${t("tag")}(id)
    )`)
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("tag")} AND column_name='retention_days'`
    if (column) {
      yield* sql.unsafe(`INSERT IGNORE INTO ${t("backup_tag_retention")} (tag_id,retention_days)
        SELECT id,retention_days FROM ${t("tag")} WHERE retention_days IS NOT NULL`)
      yield* sql.unsafe(`ALTER TABLE ${t("tag")} DROP COLUMN retention_days`)
    }
    yield* sql.unsafe(
      `ALTER TABLE ${t("instance_favorite")} MODIFY resource_kind enum('server','database','relay','app','kiln','tunnel') NOT NULL`
    )
  }),
}

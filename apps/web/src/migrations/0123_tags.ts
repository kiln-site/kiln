import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable as t, databaseTableName } from "@/lib/database-config"

export const tags: Migration = {
  id: 123,
  name: "tags",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${t("tag")} (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      name varchar(48) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL UNIQUE,
      retention_days int unsigned NULL
    )`)
    // Instance IDs are globally unique and never reused. Backups have UUIDs.
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${t("tag_member")} (
      tag_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      subject_id varchar(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY (tag_id, subject_id), KEY (subject_id),
      FOREIGN KEY (tag_id) REFERENCES ${t("tag")}(id) ON DELETE CASCADE
    )`)
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${t("schedule_tag")} (
      schedule_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      tag_id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY (schedule_id, tag_id), KEY (tag_id),
      FOREIGN KEY (schedule_id) REFERENCES ${t("schedule")}(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES ${t("tag")}(id)
    )`)
    const table = databaseTableName("schedule_target")
    const [column] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${table} AND column_name='via_tag'`
    if (!column)
      yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN via_tag boolean NOT NULL DEFAULT FALSE`
    yield* sql.unsafe(`ALTER TABLE ${t("shared_variable")}
      MODIFY scope_kind enum('personal','group','relay','app','tag') NOT NULL`)
  }),
}

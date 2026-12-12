import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable, databaseTableName } from "@/lib/database-config"

// Storage survives both the App and the connection. The writer reservation
// deliberately survives a removed Relay too, which may still serve grants.
export const appStorage: Migration = {
  id: 114,
  name: "app_storage",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const storage = databaseTable("app_storage")
    const app = databaseTable("app")
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${storage} (
      id char(32) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      owner_id varchar(191) COLLATE utf8mb4_bin NOT NULL,
      name varchar(120) NOT NULL,
      resource_root varchar(321) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      resource varchar(321) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
      writer_id char(12) CHARACTER SET ascii COLLATE ascii_bin NULL UNIQUE,
      INDEX (owner_id)
    ) DEFAULT CHARACTER SET utf8mb4`)
    const [added] = yield* sql`SELECT 1 FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=${databaseTableName("app")} AND column_name='gateway_allocation_id'`
    if (!added)
      yield* sql.unsafe(`ALTER TABLE ${app}
      ADD COLUMN gateway_allocation_id char(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD COLUMN gateway_active tinyint NOT NULL DEFAULT 1,
      ADD COLUMN gateway_read_only tinyint NOT NULL DEFAULT 0,
      ADD INDEX (gateway_allocation_id)`)
    // Keep any pre-release gateway users on their existing objects.
    yield* sql.unsafe(`INSERT INTO ${storage} (id,owner_id,name,resource_root,resource,writer_id)
      SELECT REPLACE(UUID(),'-',''),d.owner_id,a.name,d.resource_root,a.destination_resource,a.app_id
      FROM ${app} a JOIN ${databaseTable("app_destination")} d ON d.id=a.gateway_storage_id
      LEFT JOIN ${storage} s ON s.writer_id=a.app_id
      WHERE a.destination_resource IS NOT NULL AND s.id IS NULL`)
    yield* sql.unsafe(`UPDATE ${app} a JOIN ${storage} s ON s.writer_id=a.app_id
      SET a.gateway_allocation_id=s.id,a.destination_resource=NULL WHERE a.gateway_allocation_id IS NULL`)
  }),
}

import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

// Saved App credentials are intentionally disjoint from backup credentials.
// Driver-specific settings stay inside the encrypted envelope.
export const appDestinations: Migration = {
  id: 110,
  name: "app_destinations",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("app_destination")} (
 id char(12) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 owner_id varchar(191) COLLATE utf8mb4_bin NOT NULL,
 name varchar(100) NOT NULL,
 kind varchar(32) NOT NULL,
 configuration text NOT NULL,
 UNIQUE KEY (owner_id,name)
) DEFAULT CHARACTER SET utf8mb4`)
  }),
}

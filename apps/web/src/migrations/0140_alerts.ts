import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Migration } from "@/effect/migrations"
import { databaseTable } from "@/lib/database-config"

// What is wrong now and what was, each a row while it's open and after. A
// key names what's wrong with what; `open_key` holds it while the alert is
// open, so there is only ever one open alert of it.
export const alerts: Migration = {
  id: 140,
  name: "alerts",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS ${databaseTable("alert")} (
      id char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      alert_key varchar(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      open_key varchar(191) CHARACTER SET ascii COLLATE ascii_bin NULL,
      scope enum('instance','kiln') NOT NULL,
      kind varchar(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      relay_id char(12) CHARACTER SET ascii COLLATE ascii_bin NULL,
      resource_id char(12) CHARACTER SET ascii COLLATE ascii_bin NULL,
      content json NOT NULL,
      opened_at bigint unsigned NOT NULL,
      resolved_at bigint unsigned NULL,
      PRIMARY KEY (id),
      UNIQUE KEY kiln_alert_open_unique (open_key),
      KEY kiln_alert_opened_idx (opened_at),
      KEY kiln_alert_resolved_idx (resolved_at),
      KEY kiln_alert_resource_idx (relay_id, resource_id, opened_at)
    )`)
  }),
}

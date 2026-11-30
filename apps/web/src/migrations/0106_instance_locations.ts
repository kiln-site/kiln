import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// The instance directory says which Relay every instance is on, so an ID
// alone finds it. Until now it said so for game servers only. Each App,
// database and gateway takes its Relay from its own record, and a Relay is
// where it is; from here on each is recorded as it is made
// (`InstanceDirectory.claim`).
//
// An ID is bound only where the directory holds it as that kind and names no
// Relay yet, and only where one Relay has it, so nothing it already says
// changes. One whose record is gone stays unbound: it is no longer anywhere.
// Safe to run again.
export const instanceLocations: Migration = {
  id: 106,
  name: "instance_locations",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const directory = databaseTableName("instance_id")
    const now = Date.now()
    const records = [
      { column: "app_id", kind: "app", table: "app" },
      { column: "database_id", kind: "database", table: "database" },
      { column: "id", kind: "gateway", table: "tunnel_gateway" },
      { column: "instance_id", kind: "server", table: "instance" },
    ] as const
    for (const { column, kind, table } of records) {
      const placed = yield* sql.unsafe<{ id: string; relay_id: string }>(
        `SELECT \`${column}\` AS id, MIN(relay_id) AS relay_id
           FROM \`${databaseTableName(table)}\`
          GROUP BY \`${column}\`
         HAVING COUNT(DISTINCT relay_id) = 1`
      )
      yield* Effect.forEach(
        placed,
        (row) =>
          // One the directory never reserved is reserved now; one another
          // kind holds, or that names a Relay already, is left as it is.
          sql.unsafe(
            `INSERT INTO \`${directory}\` (id, kind, relay_id, created_at)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE relay_id =
               IF(kind = VALUES(kind) AND relay_id IS NULL,
                  VALUES(relay_id), relay_id)`,
            [row.id, kind, row.relay_id, now]
          ),
        { discard: true }
      )
    }
    yield* sql.unsafe(
      `UPDATE \`${directory}\` SET relay_id = id
        WHERE kind = 'relay' AND relay_id IS NULL`
    )
  }),
}

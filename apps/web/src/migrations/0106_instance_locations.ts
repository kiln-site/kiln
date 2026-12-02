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
//
// One kind of ID is first put right. A gateway's ID was reserved as a
// `tunnel` before a tunnel was one instance, and migration 0084 made a
// gateway of each that Hearth had a record of then. One whose Relay made
// it but which Hearth only recorded later, as after a connect that failed
// halfway, was left a `tunnel`, and nothing would find it as a gateway. It
// is one now. A tunnel's own ID stays a tunnel's.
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
    yield* sql.unsafe(
      `UPDATE \`${directory}\` SET kind = 'gateway'
        WHERE kind = 'tunnel' AND relay_id IS NULL
          AND id IN (SELECT id FROM \`${databaseTableName("tunnel_gateway")}\`)
          AND id NOT IN (SELECT id FROM \`${databaseTableName("tunnel")}\`)`
    )
    const batch = 500
    for (const { column, kind, table } of records) {
      const placed = yield* sql.unsafe<{ id: string; relay_id: string }>(
        `SELECT \`${column}\` AS id, MIN(relay_id) AS relay_id
           FROM \`${databaseTableName(table)}\`
          GROUP BY \`${column}\`
         HAVING COUNT(DISTINCT relay_id) = 1`
      )
      // A few statements for a large install, not one per instance. One the
      // directory never reserved is reserved now; one another kind holds,
      // or that names a Relay already, is left as it is.
      for (let start = 0; start < placed.length; start += batch) {
        const rows = placed.slice(start, start + batch)
        yield* sql.unsafe(
          `INSERT INTO \`${directory}\` (id, kind, relay_id, created_at)
           VALUES ${rows.map(() => "(?, ?, ?, ?)").join(", ")}
           ON DUPLICATE KEY UPDATE relay_id =
             IF(kind = VALUES(kind) AND relay_id IS NULL,
                VALUES(relay_id), relay_id)`,
          rows.flatMap((row) => [row.id, kind, row.relay_id, now])
        )
      }
      // What it couldn't place is said, since nothing else would: a record
      // whose ID the directory holds as another kind, or on another Relay,
      // is one no ID alone will find.
      const unplaced = yield* sql.unsafe<{ id: string }>(
        `SELECT record.\`${column}\` AS id
           FROM \`${databaseTableName(table)}\` record
           LEFT JOIN \`${directory}\` held
             ON held.id = record.\`${column}\`
            AND held.kind = ?
            AND held.relay_id = record.relay_id
          WHERE held.id IS NULL
          LIMIT 50`,
        [kind]
      )
      if (unplaced.length > 0) {
        yield* Effect.logWarning(
          `The instance directory couldn't place every ${kind}: its ID is another instance's, or two Relays record it`,
          { "instance.ids": unplaced.map(({ id }) => id).join(" ") }
        )
      }
    }
    yield* sql.unsafe(
      `UPDATE \`${directory}\` SET relay_id = id
        WHERE kind = 'relay' AND relay_id IS NULL`
    )
  }),
}

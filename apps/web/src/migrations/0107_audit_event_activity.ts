import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// Which of Hearth's audit records Activity shows as the record of a change,
// in place of the Relay's records of the requests that carried it: a
// change Hearth owns that succeeded, by an operation Activity names
// (`activityForOperation`). Each is marked as it is written, so one written
// before is never shown: its change still shows through its Relay's records,
// which name no Hearth operation to be matched by. Activity reads each
// Relay's newest first, by when each operation ended. Safe to run again.
export const auditEventActivity: Migration = {
  id: 107,
  name: "audit_event_activity",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const table = databaseTableName("audit_event")
    const [column] = yield* sql<{ name: string }>`
      SELECT column_name AS name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ${table}
         AND column_name = 'activity'
    `
    if (!column) {
      yield* sql.unsafe(
        `ALTER TABLE \`${table}\`
           ADD COLUMN \`activity\` tinyint(1) NOT NULL DEFAULT 0`
      )
    }
    const index = `${table}_activity_idx`
    const [indexed] = yield* sql<{ name: string }>`
      SELECT index_name AS name FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = ${table}
         AND index_name = ${index}
    `
    if (!indexed) {
      yield* sql.unsafe(
        `ALTER TABLE \`${table}\`
           ADD KEY \`${index}\` (\`activity\`, \`relay_id\`, \`finished_at\`)`
      )
    }
  }),
}

import { Effect } from "effect"
import { SqlClient } from "effect/sql"

import type { Migration } from "@/effect/migrations"
import { databaseTableName } from "@/lib/database-config"

// A group's icon, kept as every other icon is: a group is on no one Relay,
// so, like a person's picture, its rows have an empty Relay ID. Safe to run
// again.
export const instanceGroupIcons: Migration = {
  id: 108,
  name: "instance_group_icons",
  run: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(`ALTER TABLE \`${databaseTableName("icon")}\`
  MODIFY \`subject_kind\` enum('server','app','database','user','group') NOT NULL`)
  }),
}

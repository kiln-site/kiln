import { Effect } from "effect"
import { suggestedAlias } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Database } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

const table = () => databaseTable("instance_alias")

// Called inside the instance's creation lane. Retrying creation cannot reset
// an alias that the owner has since chosen.
export const initializeAlias = Effect.fn("InstanceAliases.initialize")(
  function* (id: string, name: string, alias?: string) {
    const db = yield* Database
    yield* db.execute(
      "alias_create",
      `INSERT IGNORE INTO ${table()} (instance_id,alias) VALUES (?,?)`,
      [id, alias ?? suggestedAlias(name)]
    )
  }
)

export const instanceAliases = Effect.fn("InstanceAliases.list")(function* () {
  const db = yield* Database
  const rows = yield* db.queryRows<
    RowDataPacket & { instance_id: string; alias: string }
  >("aliases", `SELECT instance_id,alias FROM ${table()}`)
  return new Map(rows.map((r) => [r.instance_id, r.alias]))
})

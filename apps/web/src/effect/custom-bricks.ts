import { createHash, randomUUID } from "node:crypto"

import {
  readBrick,
  supportsBrickVersion,
  type Brick,
} from "@workspace/contracts"
import { Clock, Effect, Result } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { Database } from "@/effect/database"
import { brickLinkProblem } from "@/lib/brick-catalog-source.server"
import { databaseTable } from "@/lib/database-config"

interface CustomBrickRow extends RowDataPacket {
  recipe: unknown
}

export const listCustomBricksEffect = Effect.fn("customBricks.list")(function* (
  userId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<CustomBrickRow>(
    "customBricks.list",
    `SELECT recipe
         FROM ${databaseTable("custom_brick")}
        WHERE owner_user_id = ?
        ORDER BY updated_at DESC`,
    [userId]
  )

  return rows.flatMap((row) => {
    const value = decodeJson(row.recipe)
    // One saved while recipes were kiln.brick/v1 is converted. One whose
    // link Kiln wouldn't take now is left out until it is saved again: on
    // GitHub it may have been read at a commit only a fork has.
    const parsed = readBrick(value)
    return parsed.success &&
      brickLinkProblem(parsed.data.source) === null &&
      supportsBrickVersion(
        import.meta.env.VITE_KILN_VERSION,
        parsed.data.metadata.minKilnVersion
      )
      ? [parsed.data]
      : []
  })
})

export const saveCustomBrickEffect = Effect.fn("customBricks.save")(function* (
  userId: string,
  brick: Brick
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const sourceHash = createHash("sha256").update(brick.source).digest("hex")
  yield* database.execute(
    "customBricks.save",
    `INSERT INTO ${databaseTable("custom_brick")}
         (id, owner_user_id, source_hash, source, recipe, created_at,
          updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         source = VALUES(source),
         recipe = VALUES(recipe),
         updated_at = VALUES(updated_at)`,
    [
      randomUUID(),
      userId,
      sourceHash,
      brick.source,
      JSON.stringify(brick),
      now,
      now,
    ]
  )
  return brick
})

function decodeJson(value: unknown): unknown {
  if (typeof value !== "string") return value
  return Result.getOrElse(
    Result.try(() => JSON.parse(value) as unknown),
    () => null
  )
}

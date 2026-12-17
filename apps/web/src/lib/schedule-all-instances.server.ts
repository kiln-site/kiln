import { scheduleActionSchema } from "@workspace/contracts/schedules"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import type { DatabaseTransaction } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

/**
 * Keeps every All instances target on `relayId`, with the keys its
 * schedules' steps name it by. All instances isn't any one Relay's; it's
 * kept on one only to have somewhere to keep it, the Relay Kiln's own
 * automations are on, which the editor offers it on. Each schedule moved is
 * read and rewritten holding its rows, and its revision moves on so an edit
 * opened before saves against what's there now. Returns the schedules moved.
 */
export const keepAllInstancesOn = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  relayId: string,
  now: number,
  // Only those kept on this Relay, as when it's deleted.
  from?: string
) {
  const moving = yield* transaction.queryRows<
    RowDataPacket & { relay_id: string; schedule_id: string }
  >(
    `SELECT schedule_id, relay_id FROM ${databaseTable("schedule_target")}
      WHERE target_kind = 'all' AND relay_id <> ?
        ${from === undefined ? "" : "AND relay_id = ?"}
      ORDER BY schedule_id
      FOR UPDATE`,
    from === undefined ? [relayId] : [relayId, from]
  )
  const to = `${relayId}:all:${relayId}`
  for (const target of moving) {
    const moved = `${target.relay_id}:all:${target.relay_id}`
    const actions = yield* transaction.queryRows<
      RowDataPacket & { action_config: unknown; id: string }
    >(
      `SELECT id, action_config FROM ${databaseTable("schedule_action")}
        WHERE schedule_id = ? FOR UPDATE`,
      [target.schedule_id]
    )
    for (const row of actions) {
      const action = scheduleActionSchema.parse(
        typeof row.action_config === "string"
          ? JSON.parse(row.action_config)
          : row.action_config
      )
      if (action.type === "wait" || !action.targetKeys?.includes(moved))
        continue
      yield* transaction.execute(
        `UPDATE ${databaseTable("schedule_action")}
            SET action_config = ? WHERE id = ?`,
        [
          JSON.stringify({
            ...action,
            targetKeys: action.targetKeys.map((key) =>
              key === moved ? to : key
            ),
          }),
          row.id,
        ]
      )
    }
    yield* transaction.execute(
      `UPDATE ${databaseTable("schedule_target")}
          SET relay_id = ?, target_id = ?
        WHERE schedule_id = ? AND target_kind = 'all'`,
      [relayId, relayId, target.schedule_id]
    )
    yield* transaction.execute(
      `UPDATE ${databaseTable("schedule")}
          SET revision = revision + 1, updated_at = ?
        WHERE id = ?`,
      [now, target.schedule_id]
    )
  }
  return moving.map((target) => target.schedule_id)
})

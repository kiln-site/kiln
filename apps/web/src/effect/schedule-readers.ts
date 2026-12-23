import { resourceTypeSchema } from "@workspace/contracts/instance-kind"
import type { ScheduleTarget } from "@workspace/contracts/schedules"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { Database } from "@/effect/database"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { loadResourceGrantsEffect } from "@/lib/resource-permissions"
import { canReadSchedule } from "@/lib/schedule-permissions"
import { systemOwner } from "@/lib/system-schedules"

/** What decides who may see a schedule. */
export interface ScheduleReaders {
  readonly createdBy: string
  /** Kiln's own, or of no instance: only of Kiln, Relays or shared volumes. */
  readonly kiln: boolean
  readonly tagged: boolean
  readonly targets: ReadonlyArray<ScheduleTarget>
}

interface TargetRow extends RowDataPacket {
  created_by: string
  relay_id: string
  schedule_id: string
  tagged: number
  target_id: string
  target_kind: ScheduleTarget["kind"]
  target_name: string
}

/** What decides who may see each of these schedules, for those there are. */
export const scheduleReadersEffect = Effect.fnUntraced(function* (
  ids: ReadonlyArray<string>
) {
  const readers = new Map<string, ScheduleReaders>()
  if (!ids.length) return readers
  const database = yield* Database
  const rows = yield* database.queryRows<TargetRow>(
    "schedules.readers",
    `SELECT schedule.id AS schedule_id, schedule.created_by, target.relay_id,
            target.target_kind, target.target_id, target.target_name,
            EXISTS (SELECT 1 FROM ${databaseTable("schedule_tag")} tag
                     WHERE tag.schedule_id = schedule.id) AS tagged
       FROM ${databaseTable("schedule")} schedule
       JOIN ${databaseTable("schedule_target")} target
         ON target.schedule_id = schedule.id
      WHERE schedule.deleted_at IS NULL
        AND schedule.id IN (${ids.map(() => "?").join(", ")})`,
    [...ids]
  )
  const bySchedule = new Map<string, Array<TargetRow>>()
  for (const row of rows) {
    const known = bySchedule.get(row.schedule_id)
    if (known) known.push(row)
    else bySchedule.set(row.schedule_id, [row])
  }
  for (const [id, found] of bySchedule) {
    const [first] = found
    if (!first) continue
    const targets = found.map((row): ScheduleTarget => ({
      id: row.target_id,
      kind: row.target_kind,
      name: row.target_name,
      relayId: row.relay_id,
    }))
    readers.set(id, {
      createdBy: first.created_by,
      kiln:
        first.created_by === systemOwner ||
        !targets.some(
          ({ kind }) =>
            kind === "all" || resourceTypeSchema.safeParse(kind).success
        ),
      tagged: Boolean(first.tagged),
      targets,
    })
  }
  return readers
})

/** Which of these schedules this person may see. */
export const readableSchedulesEffect = Effect.fnUntraced(function* (
  user: Pick<
    AuthenticatedUser,
    "adminView" | "id" | "isDevelopmentBypass" | "role"
  >,
  ids: ReadonlyArray<string>
) {
  const readers = yield* scheduleReadersEffect([...new Set(ids)])
  if (!readers.size) return new Set<string>()
  const grants = yield* loadResourceGrantsEffect(user.id)
  return new Set(
    [...readers].flatMap(([id, schedule]) =>
      canReadSchedule({ ...schedule, grants, user }) ? [id] : []
    )
  )
})

import {
  scheduleDefinitionSchema,
  scheduleTargetSchema,
  type ScheduleAction,
} from "@workspace/contracts/schedules"
import { z } from "zod"

export function supportsTagTargets(actions: readonly ScheduleAction[]) {
  return (
    actions.some((a) => a.type !== "wait") &&
    actions.every(
      (a) =>
        a.type === "wait" ||
        (a.type === "power" &&
          a.action !== "kill" &&
          a.targetKeys === undefined) ||
        (a.type === "backup" &&
          a.destination.kind === "local" &&
          a.consistency !== "stopped" &&
          a.targetKeys === undefined)
    )
  )
}

// A saved selector can be waiting for its first match. A Relay still gets
// an ordinary non-empty schedule or a removal, never an empty projection.
export const waitingSchedule = scheduleDefinitionSchema.safeExtend({
  targets: z.array(scheduleTargetSchema).max(2000),
})

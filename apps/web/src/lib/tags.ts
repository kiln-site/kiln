import { instanceIdSchema } from "@workspace/contracts"
import {
  scheduleDefinitionSchema,
  scheduleTargetSchema,
  type ScheduleAction,
} from "@workspace/contracts/schedules"
import { z } from "zod"

export const tagName = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(
    /^[\p{L}\p{N}][\p{L}\p{N} ._:-]*$/u,
    "Use letters, numbers, spaces, dots, dashes, underscores or colons."
  )
export const tagIds = z.array(z.uuid()).max(64)
const subjects = z
  .array(z.union([instanceIdSchema, z.uuid()]))
  .min(1)
  .max(256)
export const tagChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), name: tagName }),
  z.strictObject({
    action: z.literal("edit"),
    id: z.uuid(),
    name: tagName,
  }),
  z.strictObject({
    action: z.literal("retention"),
    id: z.uuid(),
    days: z.number().int().min(1).max(36500).nullable(),
  }),
  z.strictObject({ action: z.literal("delete"), id: z.uuid() }),
  z.strictObject({
    action: z.literal("assign"),
    subjects,
    add: tagIds,
    remove: tagIds,
  }),
])
export type TagChange = z.infer<typeof tagChange>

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

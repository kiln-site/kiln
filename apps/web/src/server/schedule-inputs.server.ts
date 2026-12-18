import { z } from "zod"

import {
  scheduleInputSchema,
  scheduleTargetSchema,
} from "@workspace/contracts/schedules"

import { tagIds } from "@/lib/tags"

// What the schedule server functions accept. Only their validators use these,
// and the client build drops validators, so the stubs browsers load at startup
// from server/schedules.ts don't bring the cron parser and Luxon. Take these
// schemas' types from here as well: a `typeof` one in server/schedules.ts
// keeps the import in the client build, which the .server name then refuses.

export const scheduleWriteSchema = scheduleInputSchema.safeExtend({
  tagIds: tagIds.optional(),
  directKeys: z.array(z.string().max(512)).max(2000).optional(),
  targets: z.array(scheduleTargetSchema).max(2000),
})

export const scheduleUpdateSchema = scheduleWriteSchema.safeExtend({
  id: z.uuid(),
  revision: z.number().int().positive(),
})

export const scheduleIdSchema = z.strictObject({ id: z.uuid() })

export type ScheduleWrite = z.infer<typeof scheduleWriteSchema>
export type ScheduleUpdate = z.infer<typeof scheduleUpdateSchema>
export type ScheduleId = z.infer<typeof scheduleIdSchema>

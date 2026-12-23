import { z } from "zod"

export const relayInstanceLifecycleStateSchema = z.enum([
  "started",
  "ready",
  "stopping",
  "stopped",
  "failed",
])

export const relayInstanceLifecycleEventSchema = z
  .object({
    state: relayInstanceLifecycleStateSchema,
    time: z.string().datetime(),
  })
  .strict()

export type RelayInstanceLifecycleState = z.infer<
  typeof relayInstanceLifecycleStateSchema
>

export type RelayInstanceLifecycleEvent = z.infer<
  typeof relayInstanceLifecycleEventSchema
>

export { relayInstanceLifecycleEventTime } from "./instance-lifecycle-time.js"

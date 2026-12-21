import { z } from "zod"

import { appServiceNameSchema } from "./app-keys.js"
import { relayInstanceLifecycleEventSchema } from "./instance-lifecycle.js"
import {
  relayInstanceResourcesSchema,
  relayInstanceSchema,
} from "./relay-instance.js"

// What a browser reads of an instance through its Relay: console lines and
// command results, resource samples, and workload usage.

export const relayConsoleLevelSchema = z.enum([
  "info",
  "warn",
  "error",
  "debug",
  "trace",
])

export const relayConsoleSegmentSchema = z.object({
  text: z.string(),
  color: z
    .string()
    .regex(/^#[\da-f]{6}$/iu)
    .optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
})

export const relayConsoleLineSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().datetime().nullable(),
  level: relayConsoleLevelSchema,
  // A step Kiln itself reports in a deployment's log, rather than the output
  // of what it ran.
  origin: z.literal("kiln").optional(),
  service: z.enum(["tailscale", "coredns"]).optional(),
  text: z.string(),
  segments: z.array(relayConsoleSegmentSchema).optional(),
})

export const relayConsoleStreamEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    instanceId: z.string().min(1),
    lifecycle: z.array(relayInstanceLifecycleEventSchema).default([]),
  }),
  z.object({
    type: z.literal("reset"),
    instanceId: z.string().min(1),
    lifecycle: z.array(relayInstanceLifecycleEventSchema),
    lines: z.array(relayConsoleLineSchema),
    truncated: z.boolean(),
  }),
  z.object({
    type: z.literal("history"),
    instanceId: z.string().min(1),
    lifecycle: z.array(relayInstanceLifecycleEventSchema),
    lines: z.array(relayConsoleLineSchema),
    truncated: z.boolean(),
  }),
  z.object({
    type: z.literal("line"),
    line: relayConsoleLineSchema,
  }),
])

export const relayResourceHistoryMaxSamples = 256

export const relayResourceStreamEventSchema = z.object({
  type: z.literal("resource"),
  instance: relayInstanceSchema,
  history: z
    .array(relayInstanceResourcesSchema)
    .max(relayResourceHistoryMaxSamples)
    .default([]),
  sequence: z.number().int().nonnegative(),
})

// A resource's usage now, null while nothing of it runs, and over the last
// minutes.
export const relayResourceUsageSchema = z.object({
  history: z
    .array(relayInstanceResourcesSchema)
    .max(relayResourceHistoryMaxSamples)
    .default([]),
  resources: relayInstanceResourcesSchema.nullable(),
})

export const relayWorkloadResourceKindSchema = z.enum(["app", "database"])

// An App's or database's usage; an App's by service too.
export const relayWorkloadUsageSchema = relayResourceUsageSchema.extend({
  services: z
    .array(relayResourceUsageSchema.extend({ service: appServiceNameSchema }))
    .max(64)
    .default([]),
})

// What a browser following an App's or database's usage receives: history
// with the first event, the latest sample with each.
export const relayWorkloadUsageEventSchema = relayWorkloadUsageSchema.extend({
  id: z.string().min(1).max(64),
  kind: relayWorkloadResourceKindSchema,
  sequence: z.number().int().nonnegative(),
  type: z.literal("resource.usage"),
})
export type RelayConsoleLevel = z.infer<typeof relayConsoleLevelSchema>
export type RelayConsoleSegment = z.infer<typeof relayConsoleSegmentSchema>
export type RelayConsoleLine = z.infer<typeof relayConsoleLineSchema>
export type RelayConsoleStreamEvent = z.infer<
  typeof relayConsoleStreamEventSchema
>
export type RelayResourceStreamEvent = z.infer<
  typeof relayResourceStreamEventSchema
>
export type RelayResourceUsage = z.infer<typeof relayResourceUsageSchema>
export type RelayWorkloadResourceKind = z.infer<
  typeof relayWorkloadResourceKindSchema
>
export type RelayWorkloadUsage = z.infer<typeof relayWorkloadUsageSchema>
export type RelayWorkloadUsageEvent = z.infer<
  typeof relayWorkloadUsageEventSchema
>

export const relayConsoleCommandResultSchema = z.object({
  accepted: z.literal(true),
  command: z.string(),
})

export const relayConsoleCompletionSchema = z.object({
  instanceId: z.string().min(1),
  supported: z.boolean(),
  completedPrefix: z.string().nullable(),
  suggestions: z.array(z.string()).max(100),
})
export type RelayConsoleCommandResult = z.infer<
  typeof relayConsoleCommandResultSchema
>
export type RelayConsoleCompletion = z.infer<
  typeof relayConsoleCompletionSchema
>

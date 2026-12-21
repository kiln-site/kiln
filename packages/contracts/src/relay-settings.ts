import { z } from "zod"

import { instanceIdSchema } from "./instance-id.js"

// A Relay's settings as Hearth edits them: its name, how Hearth reaches it,
// its proxy, and when it cleans up Docker.

export const relayConnectionSettingsSchema = z
  .object({
    hostname: z
      .string()
      .trim()
      .min(1)
      .max(253)
      .regex(
        /^(?:\[[a-f\d:]+\]|[a-z\d.-]+)$/iu,
        "Enter a hostname or IP address"
      ),
    port: z.number().int().min(1).max(65_535),
    useTls: z.boolean(),
  })
  .strict()

export const relayDockerPolicySchema = z
  .strictObject({
    appRetention: z.record(instanceIdSchema, z.number().int().min(1).max(20)),
    cacheHours: z.number().int().min(1).max(8760),
    criticalPercent: z.number().int().min(3).max(100),
    pruneCache: z.boolean(),
    startPercent: z.number().int().min(2).max(99),
    targetPercent: z.number().int().min(1).max(98),
  })
  .refine(
    ({ targetPercent, startPercent, criticalPercent }) =>
      targetPercent < startPercent && startPercent < criticalPercent,
    "Target must be below start, and start below critical."
  )
export type RelayDockerPolicy = z.infer<typeof relayDockerPolicySchema>

export const relayProxyModeSchema = z.enum([
  "none",
  "hearth",
  "traefik",
  "coolify",
])

export const relayNameSchema = z.string().trim().min(1).max(120)

export const relayProxySettingsSchema = z
  .object({
    mode: relayProxyModeSchema,
    traefikImage: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .regex(
        /^traefik(?:@sha256:[a-f0-9]{64}|:[A-Za-z0-9._-]+)$/u,
        "Use an official pinned Traefik tag or digest"
      ),
    acmeEmail: z.email().max(320).nullable(),
  })
  .strict()
export type RelayProxyMode = z.infer<typeof relayProxyModeSchema>
export type RelayProxySettings = z.infer<typeof relayProxySettingsSchema>

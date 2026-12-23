import { z } from "zod"

/**
 * Checking an App at its public address, as its visitors reach it
 * (docs/uptime.md). Hearth asks other Relays to do it, so what one network
 * sees doesn't decide alone.
 */

/** How many addresses one request asks a Relay to check. */
export const uptimeChecksPerRequest = 40

/** The answers a status check can be told to expect. */
export const uptimeStatusSchema = z.number().int().min(100).max(599)

export const uptimeCheckSchema = z
  .object({
    /** The one answer that passes, or any under 500 when it's null. */
    expectedStatus: uptimeStatusSchema.nullable(),
    id: z.string().min(1).max(64),
    url: z
      .url({ protocol: /^https$/u })
      .max(2_048)
      // Asked even of what isn't an address, which mustn't throw.
      .refine((value) => {
        if (!URL.canParse(value)) return false
        const url = new URL(value)
        return !url.username && !url.password
      }, "An address can't carry credentials"),
  })
  .strict()
export type UptimeCheck = z.infer<typeof uptimeCheckSchema>

export const relayUptimeCheckInputSchema = z
  .object({
    checks: z.array(uptimeCheckSchema).min(1).max(uptimeChecksPerRequest),
  })
  .strict()

export const uptimeCheckResultSchema = z
  .object({
    /** What went wrong, in a line, or why it can't be told. */
    detail: z.string().min(1).max(200).nullable(),
    id: z.string().min(1).max(64),
    /** From asking to the first of the answer. */
    latencyMs: z.number().int().min(0).max(60_000).nullable(),
    /** `unknown` when this Relay can't tell, as for a private address. */
    state: z.enum(["down", "unknown", "up"]),
    status: z.number().int().nullable(),
  })
  .strict()
export type UptimeCheckResult = z.infer<typeof uptimeCheckResultSchema>

export const relayUptimeCheckResultSchema = z
  .object({ results: z.array(uptimeCheckResultSchema) })
  .strict()

import { uptimeStatusSchema } from "@workspace/contracts/uptime"
import { z } from "zod"

/**
 * Uptime (docs/uptime.md): whether an App's visitors reach it, checked from
 * other Relays at its primary address, and whether Hearth reaches a Relay.
 */

/**
 * `unknown` when nothing can tell, as before it was first reached, and
 * `paused` while someone has the App stopped or the Relay paused.
 */
export type UptimeState = "down" | "paused" | "unknown" | "up"

export const uptimeIntervals = [30, 60, 300, 900] as const

export const uptimeSettingsSchema = z.strictObject({
  /** Off, for an App that opted out. */
  enabled: z.boolean(),
  /** The one answer that passes, or any under 500 when it's null. */
  expectedStatus: uptimeStatusSchema.nullable(),
  /** How many checks in a row must fail before it's down. */
  failures: z.number().int().min(1).max(10),
  intervalSeconds: z.literal(uptimeIntervals),
  /** Asked for in place of the primary address's own path. */
  path: z
    .string()
    .trim()
    .max(1_024)
    .regex(/^\/(?!\/)[^\s#\\]*$/u, "Start the path with one slash")
    // As it's sent, where a letter can take nine characters. A Relay refuses
    // every check it's asked for with one whose address is too long.
    .refine(
      (path) =>
        URL.canParse(path, "https://app") &&
        new URL(path, "https://app").href.length <= 1_024,
      "Use a shorter path"
    )
    .nullable(),
})
export type UptimeSettings = z.infer<typeof uptimeSettingsSchema>

/** How every App is checked until someone changes it. */
export const uptimeDefaults: UptimeSettings = {
  enabled: true,
  expectedStatus: null,
  failures: 2,
  intervalSeconds: 60,
  path: null,
}

/** What one Relay saw in the newest check. */
export interface UptimeVantage {
  detail: string | null
  latencyMs: number | null
  relayId: string
  /** Whether it's the App's own Relay, for want of another. */
  self: boolean
  state: "down" | "unknown" | "up"
}

/** Checks counted over an hour or a day, from its start. */
export interface UptimeBucket {
  down: number
  latencyMs: number | null
  startsAt: number
  up: number
}

export const uptimeHours = 24
export const uptimeDays = 30

export const hourMs = 3_600_000
export const dayMs = 86_400_000

/** How anything that's checked stands, and how it went until now. */
export interface Uptime {
  checkedAt: number | null
  days: Array<UptimeBucket>
  detail: string | null
  hours: Array<UptimeBucket>
  latencyMs: number | null
  /** Whether it was ever reached at this address. */
  reached: boolean
  /** Since when it has been in its state. */
  since: number | null
  state: UptimeState
}

export interface AppUptime extends Uptime {
  app: { id: string; name: string; relayId: string }
  canManage: boolean
  settings: UptimeSettings
  url: string | null
  /** Named only for those who can see the Relay. */
  vantages: Array<UptimeVantage & { name: string | null }>
}

/** A Relay's, which only Hearth checks, over its own connection to it. */
export interface RelayUptime extends Uptime {
  relay: { id: string; name: string }
}

export interface UptimeOverview {
  apps: Array<AppUptime>
  relays: Array<RelayUptime>
}

/** The share of checks that passed, or null when there were none. */
export function uptimeShare(
  buckets: ReadonlyArray<Pick<UptimeBucket, "down" | "up">>
): number | null {
  let up = 0
  let all = 0
  for (const bucket of buckets) {
    up += bucket.up
    all += bucket.up + bucket.down
  }
  return all === 0 ? null : up / all
}

/**
 * A share as a percentage. It never rounds up to 100, so an outage always
 * shows.
 */
export function formatUptimeShare(share: number): string {
  if (share === 1) return "100%"
  return `${(Math.floor(share * 10_000) / 100).toFixed(2)}%`
}

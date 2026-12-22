import { uptimeStatusSchema } from "@workspace/contracts/uptime"
import { z } from "zod"

/**
 * Uptime (docs/uptime.md): whether an App's visitors reach it, checked from
 * other Relays at its primary address, and whether Hearth reaches a Relay.
 */

/**
 * `unknown` when nothing can tell, as before it was first reached, `paused`
 * while someone has the App stopped or the Relay paused, and `uncovered` for an
 * App no Relay but its own may check.
 */
export type UptimeState = "down" | "paused" | "uncovered" | "unknown" | "up"

/** The least and the most of each number someone can choose. */
export const uptimeLimits = {
  failures: { min: 1, max: 10 },
  intervalSeconds: { min: 30, max: 3_600 },
  relays: { min: 1, max: 5 },
} as const

const within = ({ max, min }: { readonly max: number; readonly min: number }) =>
  z.number().int().min(min).max(max)
const failuresSchema = within(uptimeLimits.failures)
const intervalSchema = within(uptimeLimits.intervalSeconds)

/** How someone wants the Apps they own checked. */
export const uptimePreferencesSchema = z.strictObject({
  /** How many checks in a row must fail before an App is down. */
  failures: failuresSchema,
  intervalSeconds: intervalSchema,
  /** Whether Kiln's own Relays fill in when theirs are too few. */
  kilnRelays: z.boolean(),
  /** How many Relays other than an App's own check it. */
  relays: within(uptimeLimits.relays),
})
export type UptimePreferences = z.infer<typeof uptimePreferencesSchema>

export const uptimePreferenceDefaults: UptimePreferences = {
  failures: 2,
  intervalSeconds: 60,
  kilnRelays: true,
  relays: 3,
}

export const uptimeSettingsSchema = z.strictObject({
  /** Off, for an App that opted out. */
  enabled: z.boolean(),
  /** The one answer that passes, or any under 500 when it's null. */
  expectedStatus: uptimeStatusSchema.nullable(),
  /** Null for what its owner prefers, as the interval is. */
  failures: failuresSchema.nullable(),
  intervalSeconds: intervalSchema.nullable(),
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
  failures: null,
  intervalSeconds: null,
  path: null,
}

/** When an App is checked, and when it's down, where its owner's say counts. */
export function uptimeTiming(
  { failures, intervalSeconds }: UptimeSettings,
  preferences: UptimePreferences
): Pick<UptimePreferences, "failures" | "intervalSeconds"> {
  return {
    failures: failures ?? preferences.failures,
    intervalSeconds: intervalSeconds ?? preferences.intervalSeconds,
  }
}

/** The address to ask for, with the path someone chose. */
export function checkedUrl(url: string, { path }: UptimeSettings): string {
  return path === null ? url : new URL(path, url).href
}

/** What one Relay saw in the newest check. */
export interface UptimeVantage {
  detail: string | null
  latencyMs: number | null
  relayId: string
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
  /** Its owner's say, where its own settings leave it to them. */
  preferred: Pick<UptimePreferences, "failures" | "intervalSeconds">
  settings: UptimeSettings
  url: string | null
  /**
   * Named only for those who can see the Relay. It's one of Kiln's when its
   * owner isn't the App's.
   */
  vantages: Array<UptimeVantage & { kiln: boolean; name: string | null }>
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

/** A latency kept in whole milliseconds. */
export function formatLatency(milliseconds: number): string {
  return milliseconds < 1 ? "<1 ms" : `${milliseconds} ms`
}

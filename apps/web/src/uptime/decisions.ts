import { createHash } from "node:crypto"

import { Metric } from "effect"

import type { UptimeOwner } from "@/effect/uptime"
import type { UptimeState, UptimeVantage } from "@/lib/uptime"

export const uptimeChecks = Metric.counter("hearth.uptime.checks", {
  attributes: { unit: "{check}" },
  description: "Checks of Apps and Relays, by what they found",
  incremental: true,
})

// Relays take a moment to connect to a Hearth that just started. Until then
// one that's missing says nothing.
export const relaysConnectWithinMs = 30_000

/** Where an App or a Relay stands between checks. */
export interface UptimeStanding {
  readonly detail: string | null
  /** Checks that failed in a row, and since when. */
  readonly failures: number
  readonly failingSince: number | null
  readonly latencyMs: number | null
  readonly since: number
  readonly state: UptimeState
  /** When this address last answered. */
  readonly upAt: number | null
}

export interface UptimeVerdict {
  readonly detail: string | null
  readonly latencyMs: number | null
  readonly state: "down" | "unknown" | "up"
}

/**
 * The connected Relays to ask about an App: its owner's others, and where
 * those are too few and they allow it, Kiln's that fill in. Nobody else's is
 * ever asked, nor the App's own, which can't tell whether anyone outside
 * reaches it. They're the same few each time so its latency compares, spread
 * over all Apps. Null when none may check it, connected or not: it isn't
 * covered.
 */
export function chooseVantages<
  Relay extends {
    readonly createdBy: string | null
    readonly id: string
    readonly uptimeChecks: boolean
    readonly uptimePool: boolean
  },
>(
  app: { readonly appId: string; readonly relayId: string },
  { ownerId, preferences }: UptimeOwner,
  relays: ReadonlyArray<Relay>,
  {
    connected,
    kilnOwned,
  }: {
    readonly connected: (relay: Relay) => boolean
    readonly kilnOwned: (relay: Relay) => boolean
  }
): Array<Relay> | null {
  const others = relays.filter(
    ({ id, uptimeChecks }) => uptimeChecks && id !== app.relayId
  )
  const rank = ({ id }: Relay) =>
    createHash("sha1").update(`${app.appId}:${id}`).digest("hex")
  const ranked = (some: ReadonlyArray<Relay>) =>
    some
      .filter(connected)
      .map((relay) => [rank(relay), relay] as const)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([, relay]) => relay)
  const own = others.filter(({ createdBy }) => createdBy === ownerId)
  const pool = preferences.kilnRelays
    ? others.filter(
        (relay) =>
          relay.createdBy !== ownerId && relay.uptimePool && kilnOwned(relay)
      )
    : []
  return own.length || pool.length
    ? [...ranked(own), ...ranked(pool)].slice(0, preferences.relays)
    : null
}

/**
 * What the Relays that checked an App say together. One of several can have
 * trouble of its own, so it's down only when more than half of those that
 * can tell say so.
 */
export function judgeCheck(
  vantages: ReadonlyArray<UptimeVantage>
): UptimeVerdict {
  const up = vantages.filter(({ state }) => state === "up")
  const down = vantages.filter(({ state }) => state === "down")
  if (!up.length && !down.length)
    return {
      detail: vantages[0]?.detail ?? "No Relay could check it",
      latencyMs: null,
      state: "unknown",
    }
  if (down.length > up.length)
    return {
      detail: down[0]?.detail ?? null,
      latencyMs: null,
      state: "down",
    }
  const latencies = up
    .flatMap(({ latencyMs }) => latencyMs ?? [])
    .sort((left, right) => left - right)
  return {
    detail: null,
    latencyMs: latencies[Math.floor(latencies.length / 2)] ?? null,
    state: "up",
  }
}

/**
 * Where an App stands after a check, and what the check adds to its history.
 * Failures count once enough came in a row to call it down, all of them
 * then, so one dropped request is never downtime. An address that never
 * answered isn't down yet: its DNS may not be there.
 */
export function nextStanding(
  previous: UptimeStanding | null,
  verdict: UptimeVerdict,
  now: number,
  failuresToBeDown: number
): { counts: { down: number; up: number }; standing: UptimeStanding } {
  const since = (state: UptimeState) =>
    previous?.state === state ? previous.since : now
  const upAt = previous?.upAt ?? null
  if (verdict.state === "up")
    return {
      counts: { down: 0, up: 1 },
      standing: {
        detail: null,
        failures: 0,
        failingSince: null,
        latencyMs: verdict.latencyMs,
        since: since("up"),
        state: "up",
        upAt: now,
      },
    }
  if (verdict.state === "unknown" || upAt === null)
    return {
      counts: { down: 0, up: 0 },
      standing: {
        detail: verdict.detail,
        failures: 0,
        failingSince: null,
        latencyMs: null,
        since: since("unknown"),
        state: "unknown",
        upAt,
      },
    }
  const failures = (previous?.failures ?? 0) + 1
  const failingSince = previous?.failingSince ?? now
  const wasDown = previous?.state === "down"
  if (!wasDown && failures < failuresToBeDown)
    return {
      counts: { down: 0, up: 0 },
      standing: {
        detail: verdict.detail,
        failures,
        failingSince,
        latencyMs: null,
        since: previous?.since ?? now,
        state: previous?.state === "up" ? "up" : "unknown",
        upAt,
      },
    }
  return {
    counts: { down: wasDown ? 1 : failures, up: 0 },
    standing: {
      detail: verdict.detail,
      failures,
      failingSince,
      latencyMs: null,
      since: wasDown ? (previous?.since ?? now) : failingSince,
      state: "down",
      upAt,
    },
  }
}

/** Where an App or Relay stands while someone has it stopped: not down. */
export function pausedStanding(
  previous: UptimeStanding | null,
  now: number,
  /** Why, when it isn't what someone stopped itself. */
  detail: string | null = null
): UptimeStanding {
  return restingStanding("paused", previous, now, detail)
}

/** Where something stands while it isn't checked, and when it last answered. */
export function restingStanding(
  state: "paused" | "uncovered",
  previous: UptimeStanding | null,
  now: number,
  detail: string | null
): UptimeStanding {
  return {
    detail,
    failures: 0,
    failingSince: null,
    latencyMs: null,
    since: previous?.state === state ? previous.since : now,
    state,
    upAt: previous?.upAt ?? null,
  }
}

// Checks this much overdue say that Hearth stopped checking, not how things
// stand.
const overdueMs = 5 * 60_000

/** Whether something was last checked too long ago to tell how it stands. */
export function checkedTooLongAgo(
  { checkedAt, state }: Pick<UptimeStanding, "state"> & { checkedAt: number },
  intervalSeconds: number,
  now: number
): boolean {
  return (
    (state === "up" || state === "down") &&
    now - checkedAt > intervalSeconds * 1000 + overdueMs
  )
}

/** Whether Hearth reaches a Relay now, or someone paused it. */
export type RelayReading =
  | { readonly detail: null; readonly state: "paused" }
  | (UptimeVerdict & { readonly state: "down" | "up" })

/**
 * Whether to count what Hearth sees of a Relay now. Hearth knows of a change
 * as it happens, so that's counted at once: the first miss, being back, and
 * being paused. Whether a miss lasts is for the next regular check, so a
 * connection that drops and returns in between was never down.
 */
export function relayCheckDue(
  previous: (UptimeStanding & { readonly checkedAt: number }) | null,
  reading: RelayReading,
  now: number,
  intervalMs: number
): boolean {
  if (!previous || now - previous.checkedAt >= intervalMs) return true
  if (reading.state === "down")
    return previous.state === "up" && previous.failures === 0
  return reading.state !== previous.state || previous.failures > 0
}

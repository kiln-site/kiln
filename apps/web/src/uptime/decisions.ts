import type { UptimeState, UptimeVantage } from "@/lib/uptime"

/** Where an App stands between checks. */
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
 * answered isn't down yet: its DNS may not be there, or this network may not
 * reach its own public address.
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

/** Where an App stands while someone has it stopped: not down. */
export function pausedStanding(
  previous: UptimeStanding | null,
  now: number
): UptimeStanding {
  return {
    detail: null,
    failures: 0,
    failingSince: null,
    latencyMs: null,
    since: previous?.state === "paused" ? previous.since : now,
    state: "paused",
    upAt: previous?.upAt ?? null,
  }
}

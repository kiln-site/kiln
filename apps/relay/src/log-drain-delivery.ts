/**
 * Whether the log drain's collector is getting logs through, read from its
 * own metrics: it logs a refusal only after giving up on what was refused,
 * and nothing at all while it waits for somewhere that's down.
 */
import type { RelayLogDrainStatus } from "@workspace/contracts"

/** What the collector had done by a moment, since it started. */
export interface Deliveries {
  readonly at: number
  readonly dropped: number
  /** Requests it sent, by how each was answered: a status, or none at all. */
  readonly requests: ReadonlyMap<string, number>
  readonly sent: number
}

// Requests are counted under the first name for Loki and the second for
// OTLP, and lines likewise. Only the one in use is ever there.
const REQUESTS = {
  http_client_request_duration_seconds_count: "http_response_status_code",
  loki_write_request_duration_seconds_count: "status_code",
} as const
const SENT = new Set([
  "loki_write_sent_entries_total",
  "otelcol_exporter_sent_log_records_total",
])
const DROPPED = new Set([
  "loki_write_dropped_entries_total",
  "otelcol_exporter_send_failed_log_records_total",
])
const UNANSWERED = "-1"

/** Null when the output isn't the collector's metrics. */
export function deliveries(metrics: string, at: number): Deliveries | null {
  if (!metrics.includes("alloy_build_info")) return null
  const requests = new Map<string, number>()
  let dropped = 0
  let sent = 0
  for (const line of metrics.split("\n")) {
    const match = /^([a-z_]+)(?:\{(.*)\})? (\S+)$/u.exec(line.trim())
    const value = Number(match?.[3])
    if (!match || !Number.isFinite(value)) continue
    const [, name = "", labels = ""] = match
    if (SENT.has(name)) sent += value
    if (DROPPED.has(name)) dropped += value
    if (Object.hasOwn(REQUESTS, name)) {
      const label = REQUESTS[name as keyof typeof REQUESTS]
      const status =
        new RegExp(`(?:^|,)${label}="(\\d+)"`, "u").exec(labels)?.[1] ??
        UNANSWERED
      requests.set(status, (requests.get(status) ?? 0) + value)
    }
  }
  return { at, dropped, requests, sent }
}

/** Whether it was turned away for its credentials since it started. */
export const credentialsRefused = ({ requests }: Deliveries): boolean =>
  requests.has("401") || requests.has("403")

type Judgement = Pick<RelayLogDrainStatus, "problem" | "state">

/**
 * What came of the requests since the last look. With none since, it's still
 * as it was: the collector waits up to half a minute between tries.
 */
export function judgeDelivery(
  previous: Deliveries | null,
  current: Deliveries,
  before: Judgement
): Judgement {
  // Counting starts again with the collector.
  const restarted =
    previous !== null &&
    [...previous.requests].some(
      ([status, count]) => (current.requests.get(status) ?? 0) < count
    )
  const base = restarted ? null : previous
  const since = [...current.requests]
    .map(([status, count]) => ({
      count: count - (base?.requests.get(status) ?? 0),
      status,
    }))
    .filter(({ count }) => count > 0)
  if (since.length === 0) return before
  if (since.some(({ status }) => status.startsWith("2"))) {
    return { problem: null, state: "sending" }
  }
  const worst = since.reduce((one, other) =>
    other.count > one.count ? other : one
  )
  return { problem: problemOf(worst.status), state: "failing" }
}

function problemOf(status: string): string {
  switch (status) {
    case UNANSWERED:
      return "This Relay can't reach it. It keeps trying, and sends what it missed once it can."
    case "400":
      return "It turned some lines away (HTTP 400), as Loki does with old ones, and with ones it already has."
    case "401":
    case "403":
      return `It refused the credentials (HTTP ${status}). Correct them and this Relay sends again what Docker still has.`
    case "404":
      return "Nothing takes logs at that address (HTTP 404)."
    case "429":
      return "It's taking logs slower than they're printed (HTTP 429). This Relay slows down and keeps trying."
    default:
      return status.startsWith("5")
        ? `It's having trouble of its own (HTTP ${status}). This Relay keeps trying, and sends what it missed once it can.`
        : `It refused the logs (HTTP ${status}).`
  }
}

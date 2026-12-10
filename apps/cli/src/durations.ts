import { Duration } from "effect"
import { Flag } from "effect/cli"

// A length of time as every flag takes one: a number and a unit (500ms,
// 30s, 5m, 1h, 1d), or a number of seconds alone.

const pattern = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/u

const units = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const

/** The milliseconds `value` names, or null when it names no length. */
export const durationMillis = (value: string): number | null => {
  const match = pattern.exec(value.trim())
  if (!match) return null
  const millis =
    Number(match[1]) * units[(match[2] ?? "s") as keyof typeof units]
  return Number.isFinite(millis) && millis > 0 ? millis : null
}

// Longer than anything waits.
const MAXIMUM_MS = 24 * 3_600_000

const millisOf = (value: string) => {
  const millis = durationMillis(value)
  return millis !== null && millis <= MAXIMUM_MS ? millis : null
}

/** A duration flag, left out unless it's given. */
export const durationFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.filter(
      (value: string) => millisOf(value) !== null,
      () => "a duration such as 500ms, 30s, 5m or 1h, up to 24h"
    ),
    Flag.map((value) => Duration.millis(millisOf(value)!)),
    Flag.optional
  )

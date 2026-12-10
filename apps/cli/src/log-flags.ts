import { DateTime, Duration, Effect, Option } from "effect"
import { Flag } from "effect/cli"

import { durationMillis } from "./durations.js"

// Flags for any command that reads a log.

// An ISO date, with a time and zone if given; one without a zone is local time.
const isoDate = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/u

// Further back than any log keeps, so a while ago stays a real time.
const LONGEST_AGO_MS = 3_650 * 86_400_000

// When `value` says, as of `now`: that long ago, or that date and time.
const sinceTime = (
  value: string,
  now: DateTime.Utc
): Option.Option<DateTime.Utc> => {
  const ago = durationMillis(value)
  if (ago !== null) {
    if (ago > LONGEST_AGO_MS) return Option.none()
    return Option.some(DateTime.subtractDuration(now, Duration.millis(ago)))
  }
  if (!isoDate.test(value)) return Option.none()
  // A date alone is local midnight, not UTC.
  const millis = Date.parse(value.length === 10 ? `${value}T00:00` : value)
  return Number.isNaN(millis)
    ? Option.none()
    : Option.some(DateTime.makeUnsafe(millis))
}

export const since = Flag.String("since").pipe(
  Flag.withDescription(
    "Only lines from then on: 30s, 10m, 2h, 1d, or an ISO date and time (local unless it has a zone)"
  ),
  Flag.filter(
    (value) => Option.isSome(sinceTime(value, DateTime.makeUnsafe(0))),
    () =>
      "a while ago, such as 10m, 2h or 1d, or an ISO date and time, such as 2026-12-09T14:30:00Z"
  ),
  Flag.optional
)

export const sinceWhen = (value: Option.Option<string>) =>
  Option.match(value, {
    onNone: () => Effect.succeed(undefined),
    onSome: (text) =>
      Effect.map(DateTime.now, (now) =>
        Option.getOrUndefined(sinceTime(text, now))
      ),
  })

export const grep = Flag.String("grep").pipe(
  Flag.withDescription("Only lines containing this text (case-sensitive)"),
  Flag.optional
)

export const timestamps = Flag.Boolean("timestamps").pipe(
  Flag.withAlias("t"),
  Flag.withDescription("Start each line with the time it was written"),
  Flag.withDefault(false)
)

export const lineText = (
  line: { readonly timestamp: string | null; readonly text: string },
  timestamps: boolean
) =>
  timestamps && line.timestamp !== null
    ? `${line.timestamp} ${line.text}`
    : line.text

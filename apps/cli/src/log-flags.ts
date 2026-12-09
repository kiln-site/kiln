import { DateTime, Duration, Effect, Option } from "effect"
import { Flag } from "effect/cli"

// Flags that narrow a log to some of its lines and show them, for any
// command that reads a log.

const ago = /^(\d{1,6})([smhd])$/u
const unitMillis = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const
// An ISO date, with or without its time; one without a zone is local.
const isoDate = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/u

// When `value` says, as of `now`: that long ago, or that date and time.
const sinceTime = (
  value: string,
  now: DateTime.Utc
): Option.Option<DateTime.Utc> => {
  const relative = ago.exec(value)
  if (relative) {
    const [, amount, unit] = relative
    return Option.some(
      DateTime.subtractDuration(
        now,
        Duration.millis(
          Number(amount) * unitMillis[unit as keyof typeof unitMillis]
        )
      )
    )
  }
  return isoDate.test(value)
    ? Option.map(DateTime.make(value), DateTime.toUtc)
    : Option.none()
}

/** Only lines from a time on: a while ago, or a date and time. */
export const since = Flag.String("since").pipe(
  Flag.withDescription(
    "Only lines from then on: a while ago, such as 30s, 10m, 2h or 1d, or an ISO date and time, such as 2026-12-09T14:30:00Z (local time without a zone)"
  ),
  Flag.filter(
    (value) => Option.isSome(sinceTime(value, DateTime.makeUnsafe(0))),
    () =>
      "a while ago, such as 10m, 2h or 1d, or an ISO date and time, such as 2026-12-09T14:30:00Z"
  ),
  Flag.optional
)

/** The time `--since` names, now; undefined without it. */
export const sinceWhen = (value: Option.Option<string>) =>
  Option.match(value, {
    onNone: () => Effect.succeed(undefined),
    onSome: (text) =>
      Effect.map(DateTime.now, (now) =>
        Option.getOrUndefined(sinceTime(text, now))
      ),
  })

/** Only lines that contain some text. */
export const grep = Flag.String("grep").pipe(
  Flag.withDescription(
    "Only lines that contain this text, exactly as written (case-sensitive, not a pattern)"
  ),
  Flag.filter(
    (value) => value.length >= 1 && value.length <= 256,
    () => "text of 1 to 256 characters"
  ),
  Flag.optional
)

export const timestamps = Flag.Boolean("timestamps").pipe(
  Flag.withAlias("t"),
  Flag.withDescription("Start each line with the time it was written"),
  Flag.withDefault(false)
)

/** A line as a person reads it, with its time when `timestamps` asks. */
export const lineText = (
  line: { readonly timestamp: string | null; readonly text: string },
  timestamps: boolean
) =>
  timestamps && line.timestamp !== null
    ? `${line.timestamp} ${line.text}`
    : line.text

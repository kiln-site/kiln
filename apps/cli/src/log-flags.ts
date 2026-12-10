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
// An ISO date and time with its zone, read as it says.
const zonedDate = /^\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/u
// One without a zone, or a date alone, is the CLI's local time.
const localDate =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?)?$/u

const localTime = (value: string): Option.Option<DateTime.Utc> => {
  const parts = localDate.exec(value)
  if (!parts) return Option.none()
  // A fraction is of a second: `.5` is 500 milliseconds.
  const fraction = parts[7]
  if (fraction !== undefined) parts[7] = fraction.padEnd(3, "0")
  const [year, month, day, hour, minute, second, millis] = parts
    .slice(1)
    .map((part) => Number(part ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  const date = new Date(year, month - 1, day, hour, minute, second, millis)
  // A day or month that doesn't exist rolls over, and isn't taken.
  return date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day &&
    date.getHours() === hour &&
    date.getMinutes() === minute
    ? Option.some(DateTime.makeUnsafe(date.getTime()))
    : Option.none()
}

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
  return zonedDate.test(value)
    ? Option.map(DateTime.make(value), DateTime.toUtc)
    : localTime(value)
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

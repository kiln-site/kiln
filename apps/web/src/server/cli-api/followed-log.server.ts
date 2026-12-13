import { hash } from "node:crypto"

import {
  cliLogEventMaxBytes,
  relayInstanceLifecycleEventTime as lifecycleEventTime,
  type CliLogEvent,
  type RelayConsoleLine,
  type RelayConsoleStreamEvent,
} from "@workspace/contracts"
import { Array as Arr, Clock, Effect, Option, Queue, Stream } from "effect"

import type { LogFilter } from "@/server/cli-api/log-filter.server"

export type RelayLogEvent = Exclude<RelayConsoleStreamEvent, { type: "ready" }>
type RelayLogBatch = Extract<RelayLogEvent, { type: "reset" }>

export const cliLogLine = (line: RelayConsoleLine) => ({
  timestamp: line.timestamp,
  level: line.level,
  text: line.text,
})

// How long a log's first lines wait for the next of its older ones before
// they go without them, and how long they wait for all of them. The Relay
// sends them back to back; new lines meanwhile don't hold them up.
const OLDER_LINES_WAIT_MS = 500
const FIRST_LINES_WAIT_MS = 3_000

// Room for the batch's type, cursor, flag and brackets.
const BATCH_ENVELOPE_BYTES = 256

type CliLogLine = ReturnType<typeof cliLogLine>

// The newest of `lines` whose batch fits in the event the CLI reads. A
// Relay's line fits in one on its own, being cut to fit a smaller frame.
const newestThatFit = (lines: ReadonlyArray<CliLogLine>) => {
  let bytes = BATCH_ENVELOPE_BYTES
  let start = lines.length
  while (start > 0) {
    const size = Buffer.byteLength(JSON.stringify(lines[start - 1])) + 1
    if (bytes + size > cliLogEventMaxBytes) break
    bytes += size
    start -= 1
  }
  return lines.slice(start)
}

// Cursor parts are 128-bit digests to keep each event small. A build can
// repeat both text and timestamp, but the Relay gives each line its own ID.
const digest = (value: string) => hash("sha256", value).slice(0, 32)
const sessionCursor = (stream: string | undefined, startedAt: string | null) =>
  `${digest(JSON.stringify([stream, startedAt]))}.`

/**
 * A Relay console as the CLI follows it. The Relay starts each log, when it
 * is subscribed to and whenever a new one replaces it (a new deployment, or
 * the container starting again), with a `reset` of its newest lines, and
 * sends its older lines after that as `history`, newest first. This gathers
 * a log's latest lines, up to `limit` that fit in one event, into one batch:
 * the first as `history`, a later one, from a new log, as `reset`. New lines
 * that come meanwhile follow it, each once and in order. Older lines that
 * come once a batch has gone, such as from a slow backfill, came before what
 * was sent and are dropped. Only the lines `filter` keeps are sent, and
 * `limit` counts those. With `after`, the first batch instead fills in
 * any missed lines from the same session or signals a gap or replacement.
 */
export const followedLog = <E>(
  events: Stream.Stream<RelayLogEvent, E>,
  limit: number,
  filter: LogFilter,
  { after, stream }: { after?: string; stream?: string } = {}
): Stream.Stream<CliLogEvent, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Stream.toQueue(events, { capacity: 64 })
      let sent = false
      let session = sessionCursor(stream, null)
      const cursor = (line: RelayConsoleLine) => session + digest(line.id)
      const lineEvent = (line: RelayConsoleLine): CliLogEvent => ({
        type: "line",
        cursor: cursor(line),
        line: cliLogLine(line),
      })
      // A new log that came while the last one's lines were gathered.
      let replacing: RelayLogBatch | undefined

      // A log's batch, gathered until it has `limit` lines, none older are
      // left, or they stop coming, then the new lines that came meanwhile.
      // One that ends meanwhile sends what it has; the next pull ends it. A
      // new log meanwhile sends them too, so the last of the old one, such
      // as the error it ended with, isn't lost.
      const gather = Effect.fnUntraced(function* (reset: RelayLogBatch) {
        const startedAt = lifecycleEventTime(reset.lifecycle, "started")
        session = sessionCursor(stream, startedAt)
        const resume = !sent && after !== undefined && after.startsWith(session)
        const findCursor = (batch: ReadonlyArray<RelayConsoleLine>) =>
          resume && after !== session
            ? batch.findIndex((line) => cursor(line) === after)
            : -1
        let lines = [...reset.lines]
        let position = findCursor(lines)
        let kept = lines.filter(filter.keeps).length
        const newer: Array<RelayConsoleLine> = []
        let truncated = reset.truncated
        // None older than the oldest so far would be kept.
        const exhausted = () => lines.length > 0 && filter.endsBefore(lines[0]!)
        const began = yield* Clock.currentTimeMillis
        const cap = began + FIRST_LINES_WAIT_MS
        let until = Math.min(began + OLDER_LINES_WAIT_MS, cap)
        // On reconnect, look back to the last delivered line even when
        // more than --limit new lines arrived during the interruption.
        while (
          truncated &&
          (resume ? position < 0 : kept < limit) &&
          !exhausted()
        ) {
          const now = yield* Clock.currentTimeMillis
          if (now >= until) break
          const next = yield* Queue.take(queue).pipe(
            Effect.timeoutOption(until - now),
            Effect.option,
            Effect.map(Option.flatten)
          )
          if (Option.isNone(next)) break
          const event = next.value
          if (event.type === "line") newer.push(event.line)
          else if (event.type === "reset") {
            replacing = event
            break
          } else if (
            lifecycleEventTime(event.lifecycle, "started") === startedAt
          ) {
            position = findCursor(event.lines)
            lines = [...event.lines, ...lines]
            kept += event.lines.filter(filter.keeps).length
            truncated = event.truncated
            until = Math.min(
              (yield* Clock.currentTimeMillis) + OLDER_LINES_WAIT_MS,
              cap
            )
          }
        }
        const live = newer.filter(filter.keeps).map(lineEvent)
        if (
          resume &&
          (position >= 0 || (after === session && (!truncated || exhausted())))
        ) {
          sent = true
          const missed = [
            ...lines
              .slice(position + 1)
              .filter(filter.keeps)
              .map(lineEvent),
            ...live,
          ]
          // Start even a quiet HTTP response now, without replaying a line.
          if (Arr.isArrayNonEmpty(missed)) return missed
          return Arr.of<CliLogEvent>({
            type: "history",
            cursor: after,
            lines: [],
            truncated: false,
          })
        }
        // If the cursor fell out of retained history, report the gap. A
        // different session is a real reset, even if its first line repeats.
        const matching = lines.filter(filter.keeps)
        const batchLines = newestThatFit(matching.slice(-limit).map(cliLogLine))
        const batch: CliLogEvent = {
          type: sent || (after !== undefined && !resume) ? "reset" : "history",
          // A filtered batch may be empty even though we have a position.
          cursor: lines.length ? cursor(lines.at(-1)!) : session,
          lines: batchLines,
          truncated:
            resume ||
            (truncated && !exhausted()) ||
            batchLines.length < matching.length,
        }
        sent = true
        return Arr.prepend(live, batch)
      })

      const pull = Effect.gen(function* () {
        for (;;) {
          const event = replacing ?? (yield* Queue.take(queue))
          replacing = undefined
          if (event.type === "line") {
            if (filter.keeps(event.line)) return Arr.of(lineEvent(event.line))
            continue
          }
          if (event.type === "reset") return yield* gather(event)
          // Older lines of a log whose batch has gone.
        }
      })
      return Stream.fromPull(Effect.succeed(pull))
    })
  )

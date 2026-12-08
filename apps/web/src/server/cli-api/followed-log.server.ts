import {
  relayInstanceLifecycleEventTime as lifecycleEventTime,
  type CliLogEvent,
  type RelayConsoleLine,
  type RelayConsoleStreamEvent,
} from "@workspace/contracts"
import { Array as Arr, Effect, Option, Queue, Stream } from "effect"

export type RelayLogEvent = Exclude<RelayConsoleStreamEvent, { type: "ready" }>
type RelayLogBatch = Extract<RelayLogEvent, { type: "reset" }>

export const cliLogLine = (line: RelayConsoleLine) => ({
  timestamp: line.timestamp,
  level: line.level,
  text: line.text,
})

// How long a log's first lines wait for the next of its older ones before
// they go without them. The Relay sends them back to back.
const OLDER_LINES_WAIT = "500 millis"

/**
 * A Relay console as the CLI follows it. The Relay starts each log, when it
 * is subscribed to and whenever a new one replaces it (a new deployment, or
 * the container starting again), with a `reset` of its newest lines, and
 * sends its older lines after that as `history`, newest first. This gathers
 * a log's lines, up to `limit`, into one batch: the first as `history`, a
 * later one, from a new log, as `reset`. Older lines that come once a batch
 * has gone, such as from a slow backfill, came before what was sent and
 * are dropped; new ones follow as they come.
 */
export const followedLog = <E>(
  events: Stream.Stream<RelayLogEvent, E>,
  limit: number
): Stream.Stream<CliLogEvent, E> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Stream.toQueue(events, { capacity: 64 })
      let sent = false

      // A log's lines from its first batch, gathered until there are
      // `limit`, none older are left, or none come for a while. One that
      // ends meanwhile sends what it has; the next pull ends it.
      const gather = Effect.fnUntraced(function* (first: RelayLogBatch) {
        let reset = first
        let lines = [...first.lines]
        let newer: Array<RelayConsoleLine> = []
        let truncated = first.truncated
        while (truncated && lines.length + newer.length < limit) {
          const next = yield* Queue.take(queue).pipe(
            Effect.timeoutOption(OLDER_LINES_WAIT),
            Effect.option,
            Effect.map(Option.flatten)
          )
          if (Option.isNone(next)) break
          const event = next.value
          if (event.type === "line") newer.push(event.line)
          else if (event.type === "reset") {
            // Replaced before it was sent: only the new log matters.
            reset = event
            lines = [...event.lines]
            newer = []
            truncated = event.truncated
          } else if (
            lifecycleEventTime(event.lifecycle, "started") ===
            lifecycleEventTime(reset.lifecycle, "started")
          ) {
            lines = [...event.lines, ...lines]
            truncated = event.truncated
          }
        }
        const all = [...lines, ...newer]
        const kept = all.slice(-limit)
        const batch: CliLogEvent = {
          type: sent ? "reset" : "history",
          lines: kept.map(cliLogLine),
          truncated: truncated || kept.length < all.length,
        }
        sent = true
        return batch
      })

      const pull = Effect.gen(function* () {
        for (;;) {
          const event = yield* Queue.take(queue)
          if (event.type === "line") {
            return Arr.of<CliLogEvent>({
              type: "line",
              line: cliLogLine(event.line),
            })
          }
          if (event.type === "reset") return Arr.of(yield* gather(event))
          // Older lines of a log whose batch has gone.
        }
      })
      return Stream.fromPull(Effect.succeed(pull))
    })
  )

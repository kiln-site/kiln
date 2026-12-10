import type { CliLogEvent } from "@workspace/contracts"
import { Duration, Effect, Sink, Stream } from "effect"

import { Hearth } from "../api.js"
import { commandError, exitCodes } from "../errors.js"
import { Json } from "../globals.js"
import type { InstanceKind } from "../kinds.js"
import { answer, line, lines } from "../output.js"
import { expectKind } from "./instances.js"

// `kiln console <id> <command> --wait`: listens to the console, sends the command, prints what follows.

export interface ConsoleReplyOptions {
  // How long without a new line ends it, unless `until` is given.
  readonly quietFor: Duration.Duration | null
  readonly timeout: Duration.Duration
  readonly until: RegExp | null
}

type ConsoleLine = Extract<CliLogEvent, { type: "line" }>["line"]

/** Why the lines stopped. */
type Ended = "match" | "quiet" | "timeout" | "closed"

/** Sends `command` and answers the lines that follow until `until`, `quietFor` or `timeout`. */
export const consoleReply = (
  id: string,
  command: string,
  options: ConsoleReplyOptions,
  kind?: InstanceKind
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const json = yield* Json
      yield* expectKind(id, kind, "console")
      const events = yield* api.logs.stream({
        params: { id },
        query: { limit: 1 },
      })
      // Peeling the first event makes the CLI listen before the command goes.
      const [, rest] = yield* Stream.peel(events, Sink.head())
      yield* api.servers.console({ params: { id }, payload: { command } })

      let ended: Ended = "quiet"
      const replies = rest.pipe(
        // A restart's new console, as `restart` starts, comes as a batch.
        Stream.flatMap((event) =>
          event.type === "line"
            ? Stream.make(event.line)
            : Stream.fromIterable(event.lines)
        ),
        Stream.concat(
          Stream.fromEffectDrain(
            Effect.sync(() => {
              ended = "closed"
            })
          )
        ),
        (lines) =>
          options.quietFor === null
            ? lines
            : Stream.timeout(lines, options.quietFor),
        Stream.takeUntil((consoleLine) => {
          if (!options.until?.test(consoleLine.text)) return false
          ended = "match"
          return true
        }),
        Stream.interruptWhen(
          Effect.sleep(options.timeout).pipe(
            Effect.andThen(
              Effect.sync(() => {
                ended = "timeout"
              })
            )
          )
        )
      )
      const unmatched = () =>
        options.until !== null && ended !== "match"
          ? commandError({
              code: "timeout",
              exitCode: exitCodes.timeout,
              message:
                ended === "closed"
                  ? "The console closed before a line matched --until."
                  : `No line matched --until within ${Duration.format(options.timeout)}.`,
            })
          : undefined

      if (json) {
        return Stream.fromEffect(
          Effect.map(Stream.runCollect(replies), (collected) =>
            answer(
              { command, lines: collected, ended },
              ({ lines: shown }: { lines: ReadonlyArray<ConsoleLine> }) =>
                lines(shown.map((shownLine) => shownLine.text)),
              unmatched()
            )
          )
        )
      }
      return replies.pipe(
        Stream.map((consoleLine) =>
          answer(consoleLine, (shown: ConsoleLine) => line(shown.text))
        ),
        Stream.concat(
          Stream.suspend(() => {
            const failure = unmatched()
            return failure ? Stream.fail(failure) : Stream.empty
          })
        )
      )
    })
  )

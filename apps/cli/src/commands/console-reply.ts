import type { CliLogEvent } from "@workspace/contracts"
import { Duration, Effect, Option, Sink, Stream } from "effect"

import { Hearth } from "../api.js"
import { commandError, exitCodes } from "../errors.js"
import { Json } from "../globals.js"
import type { InstanceKind } from "../kinds.js"
import { answer, line, lines } from "../output.js"
import { expectKind } from "./instances.js"
import { deadline } from "./watch.js"

// `kiln console <id> <command> --wait`: a command sent to a game server's
// console, and the lines it prints after. The console is followed before
// the command is sent, so no line of its answer comes before the CLI
// listens; lines the server printed just before it may come with them.

export interface ConsoleReplyOptions {
  // How long without a new line ends it, unless `until` is given.
  readonly quietFor: Duration.Duration | null
  readonly timeout: Duration.Duration
  readonly until: RegExp | null
}

type ConsoleLine = Extract<CliLogEvent, { type: "line" }>["line"]

/** Why the lines stopped: one matched, it went quiet, or time ran out. */
type Ended = "match" | "quiet" | "timeout" | "closed"

/**
 * Sends `command` and answers each line that follows, until `until`
 * matches one, none comes for `quietFor`, or `timeout` passes. With
 * `--json` the lines come in one document once it ends. Waiting for a line
 * that never matched ends the command as timed out, after what came.
 */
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
      // `timeout` counts from here: opening the console and sending the
      // command take from it too.
      const { remaining, within } = yield* deadline(options.timeout)
      // One sent and not answered in time may have run, so it isn't one to
      // simply send again.
      const late = (message: string, sent?: string) =>
        commandError({
          code: "timeout",
          exitCode: exitCodes.timeout,
          message,
          ...(sent ? { detail: sent } : {}),
          retryable: sent === undefined,
        })
      const unsent = () =>
        late(
          `The console didn't open within ${Duration.format(options.timeout)}, so the command wasn't sent.`
        )
      // Its first event comes once the Relay has let the CLI in, carrying
      // the console's latest line, which came before the command.
      const [first, rest] = yield* within(
        Effect.gen(function* () {
          yield* expectKind(id, kind, "console")
          const events = yield* api.logs.stream({
            params: { id },
            query: { limit: 1 },
          })
          return yield* Stream.peel(events, Sink.head())
        }),
        unsent
      )
      if (Option.isNone(first)) {
        return yield* commandError({
          code: "console_closed",
          message: "The console closed before the command was sent.",
          retryable: true,
        })
      }
      yield* within(
        api.servers.console({ params: { id }, payload: { command } }),
        () =>
          late(
            `Hearth didn't take the command within ${Duration.format(options.timeout)}.`,
            "It may still have been sent."
          ),
        () =>
          late(
            `The ${Duration.format(options.timeout)} --timeout ran out before the command was sent.`
          )
      )
      const left = yield* remaining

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
          Effect.sleep(left).pipe(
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

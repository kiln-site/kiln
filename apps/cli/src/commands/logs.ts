import type { CliLogSelection } from "@workspace/contracts"
import { Clock, Effect, Option, Schedule, Stream } from "effect"
import { Command, Flag } from "effect/cli"
import { HttpClientError } from "effect/http"

import { asking, askingStream, Hearth } from "../api.js"
import {
  commandError,
  exitCodes,
  toCommandError,
  usageError,
} from "../errors.js"
import { aNoun, type InstanceKind } from "../kinds.js"
import { grep, lineText, since, sinceWhen, timestamps } from "../log-flags.js"
import { answer, line, lines } from "../output.js"
import { instanceId, limit } from "../params.js"
import { expectKind } from "./instances.js"

// `kiln logs <id>`, and `kiln <kind> logs <id>` with the kind checked.

interface Options {
  readonly id: string
  readonly limit: number
  readonly service: Option.Option<string>
  readonly deployment: boolean
  readonly since: Option.Option<string>
  readonly grep: Option.Option<string>
  readonly timestamps: boolean
}

// Which log and which of its lines Hearth reads, from the flags.
const selection = Effect.fnUntraced(function* (input: Options) {
  if (Option.isSome(input.service) && input.deployment) {
    return yield* usageError("Pass --service or --deployment, not both.")
  }
  const when = yield* sinceWhen(input.since)
  const selected: CliLogSelection = {
    ...(Option.isSome(input.service) ? { service: input.service.value } : {}),
    ...(input.deployment ? { source: "deployment" as const } : {}),
    ...(when === undefined ? {} : { since: when }),
    ...(Option.isSome(input.grep) ? { grep: input.grep.value } : {}),
  }
  return selected
})

const history = (input: Options, kind: InstanceKind | undefined) =>
  Effect.gen(function* () {
    const query = yield* selection(input)
    yield* expectKind(input.id, kind, "logs")
    const { api } = yield* Hearth
    const logs = yield* api.logs.history({
      params: { id: input.id },
      query: { limit: input.limit, ...query },
    })
    return answer(logs, ({ lines: logLines }) =>
      lines(logLines.map((logLine) => lineText(logLine, input.timestamps)))
    )
  })

// Fetch reports a broken body reader as a DecodeError with its cause.
// The NDJSON size limit also gives a DecodeError, but without a cause.
// Malformed JSON and schema errors must still end the command immediately.
const logReadError = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "DecodeError" &&
  error.reason.cause !== undefined
    ? commandError({
        code: "network_error",
        exitCode: exitCodes.network,
        retryable: true,
        message: "The connection to Hearth broke while reading the log.",
      })
    : error

/**
 * Follows a log: its latest lines, up to `limit`, then each new line. Hearth
 * sends a `reset` only when a new log replaces it, such as a new
 * deployment's: `--json` passes it on, and a person is told the log changed
 * before its lines.
 */
const follow = (input: Options, kind: InstanceKind | undefined) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const query = yield* selection(input)
      yield* expectKind(input.id, kind, "logs")
      const { api } = yield* Hearth
      let after: string | undefined
      const clock = yield* Clock.Clock
      let acknowledgedAt: number | undefined
      let failures = 0
      const events = Stream.unwrap(
        Effect.gen(function* () {
          const body = yield* api.logs.stream({
            params: { id: input.id },
            query: { limit: input.limit, ...query, ...(after && { after }) },
          })
          return Stream.mapError(body, logReadError)
        })
      ).pipe(
        // A quiet resume acknowledges the same position without replaying it.
        Stream.filter((event) => {
          if (
            event.type !== "history" ||
            event.cursor !== after ||
            event.lines.length > 0
          )
            return true
          acknowledgedAt = clock.currentTimeMillisUnsafe()
          return false
        }),
        Stream.retry(($) =>
          $(Schedule.forever).pipe(
            Schedule.while(({ input: error, attempt, now }) => {
              // Real output resets Stream.retry. A healthy but quiet stream
              // can also outlive an idle proxy timeout. Refill its budget
              // without allowing immediate disconnects to loop forever.
              if (
                attempt === 1 ||
                (acknowledgedAt !== undefined && now - acknowledgedAt >= 10_000)
              ) {
                failures = 0
              }
              acknowledgedAt = undefined
              const failure = toCommandError(error)
              const resuming = after !== undefined
              return (
                failure.retryable &&
                (failure.code === "network_error" ||
                  (resuming && /^http_50[234]$/u.test(failure.code))) &&
                ++failures <= (resuming ? 14 : 3)
              )
            }),
            Schedule.modifyDelay(() =>
              Effect.succeed(Math.min(500 * 2 ** (failures - 1), 5_000))
            )
          )
        )
      )
      return Stream.map(events, ({ cursor, ...event }) => {
        const gap = after !== undefined && event.type === "history"
        after = cursor
        return answer(event, () => {
          const logLines = event.type === "line" ? [event.line] : event.lines
          const marker =
            event.type === "reset"
              ? line("--- New log: the log source changed or restarted ---")
              : gap
                ? line("--- Some lines may be missing after reconnecting ---")
                : ""
          return `${marker}${lines(
            logLines.map((logLine) => lineText(logLine, input.timestamps))
          )}`
        })
      })
    })
  )

export const logs = (kind?: InstanceKind) =>
  Command.make(
    "logs",
    {
      id: instanceId,
      limit: limit(2_000, 5_000),
      follow: Flag.Boolean("follow").pipe(
        Flag.withAlias("f"),
        Flag.withDescription("Keep printing new lines until interrupted"),
        Flag.withDefault(false)
      ),
      service: Flag.String("service").pipe(
        Flag.withDescription("An App service's output to read"),
        Flag.optional
      ),
      deployment: Flag.Boolean("deployment").pipe(
        Flag.withDescription("Read an App's latest deployment log"),
        Flag.withDefault(false)
      ),
      since,
      grep,
      timestamps,
    },
    (input) =>
      input.follow
        ? askingStream(() => follow(input, kind))(input)
        : asking(() => history(input, kind))(input)
  ).pipe(
    Command.withDescription(
      kind === undefined
        ? "Show an instance's recent log, or follow it"
        : `Show ${aNoun(kind)}'s recent log, or follow it`
    )
  )

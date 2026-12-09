import type { CliLogEvent, CliLogSelection } from "@workspace/contracts"
import { Effect, Option, Stream } from "effect"
import { Command, Flag } from "effect/cli"

import { asking, askingStream, Hearth } from "../api.js"
import { usageError } from "../errors.js"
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

/**
 * Follows a log: its latest lines, up to `count`, then each new line. Hearth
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
      const events = yield* api.logs.stream({
        params: { id: input.id },
        query: { limit: input.limit, ...query },
      })
      const human = (event: CliLogEvent) => {
        const logLines = event.type === "line" ? [event.line] : event.lines
        const marker =
          event.type === "reset"
            ? line(
                "--- New log: a new deployment started, or the container started again ---"
              )
            : ""
        return `${marker}${lines(
          logLines.map((logLine) => lineText(logLine, input.timestamps))
        )}`
      }
      return Stream.map(events, (event) => answer(event, human))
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
        Flag.withDescription(
          "An App's service whose container output to read; its only service, or only running one, when left out"
        ),
        Flag.filter(
          (name) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u.test(name),
          () => "a service's name, as its Compose file names it"
        ),
        Flag.optional
      ),
      deployment: Flag.Boolean("deployment").pipe(
        Flag.withDescription(
          "Read an App's latest deployment's build and deploy log instead of a service's output"
        ),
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

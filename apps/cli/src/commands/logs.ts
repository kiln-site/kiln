import type { CliLogEvent } from "@workspace/contracts"
import { Effect, Stream } from "effect"
import { Command, Flag } from "effect/cli"

import { asking, askingStream, Hearth } from "../api.js"
import { aNoun, type InstanceKind } from "../kinds.js"
import { answer, line, lines } from "../output.js"
import { instanceId, limit } from "../params.js"
import { expectKind } from "./instances.js"

// `kiln logs <id>`, and `kiln <kind> logs <id>` with the kind checked.

const history = (id: string, kind: InstanceKind | undefined, count: number) =>
  Effect.gen(function* () {
    yield* expectKind(id, kind, "logs")
    const { api } = yield* Hearth
    const logs = yield* api.logs.history({
      params: { id },
      query: { limit: count },
    })
    return answer(logs, ({ lines: logLines }) =>
      lines(logLines.map((logLine) => logLine.text))
    )
  })

/**
 * Follows a log: its latest lines, up to `count`, then each new line. Hearth
 * sends a `reset` only when a new log replaces it, such as a new
 * deployment's: `--json` passes it on, and a person is told the log changed
 * before its lines.
 */
const follow = (id: string, kind: InstanceKind | undefined, count: number) =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* expectKind(id, kind, "logs")
      const { api } = yield* Hearth
      const events = yield* api.logs.stream({
        params: { id },
        query: { limit: count },
      })
      let shown = false
      const human = (event: CliLogEvent) => {
        const texts =
          event.type === "line"
            ? [event.line.text]
            : event.lines.map((logLine) => logLine.text)
        const marker =
          event.type === "reset" && shown
            ? line(
                "--- New log: a new deployment started, or the container started again ---"
              )
            : ""
        shown ||= texts.length > 0
        return `${marker}${lines(texts)}`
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
    },
    (input) =>
      input.follow
        ? askingStream(() => follow(input.id, kind, input.limit))(input)
        : asking(() => history(input.id, kind, input.limit))(input)
  ).pipe(
    Command.withDescription(
      kind === undefined
        ? "Show an instance's recent log, or follow it"
        : `Show ${aNoun(kind)}'s recent log, or follow it`
    )
  )

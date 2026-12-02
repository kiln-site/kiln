import type { CliLogEvent } from "@workspace/contracts"
import { Array as Arr, Effect, Option, Stream } from "effect"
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

type LogLine = Extract<CliLogEvent, { type: "line" }>["line"]

const sameLine = (a: LogLine, b: LogLine) =>
  a.timestamp === b.timestamp && a.level === b.level && a.text === b.text

/**
 * Follows a log: what it holds so far, up to `count` lines, then each new
 * line. A later batch (`reset`) is the log again from its start, after a
 * reconnect or once it was replaced: `--json` passes it on whole, and a
 * person is shown what follows the last line they saw in it, or, when it
 * isn't there, a marker and the batch's last `count` lines.
 */
const follow = (id: string, kind: InstanceKind | undefined, count: number) =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* expectKind(id, kind, "logs")
      const { api } = yield* Hearth
      const events = yield* api.logs.stream({ params: { id } })
      let first = true
      let last: LogLine | undefined
      const shown = (shownLines: ReadonlyArray<LogLine>) => {
        last = shownLines.at(-1) ?? last
        return lines(shownLines.map((logLine) => logLine.text))
      }
      const human = (event: CliLogEvent) => {
        if (event.type === "line") return shown([event.line])
        const seen = last
        const at = seen
          ? Arr.findLastIndex(event.lines, (logLine) => sameLine(logLine, seen))
          : Option.none<number>()
        if (Option.isSome(at)) return shown(event.lines.slice(at.value + 1))
        return `${seen ? line("--- The log was replaced; its latest lines follow ---") : ""}${shown(event.lines.slice(-count))}`
      }
      return Stream.map(events, (event) => {
        if (event.type === "line" || !first) return answer(event, human)
        first = false
        // The first batch, to as many lines as were asked for.
        const limited = {
          ...event,
          lines: event.lines.slice(-count),
          truncated: event.truncated || event.lines.length > count,
        }
        return answer(limited, human)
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

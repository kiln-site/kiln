import type { CliActivityEntry } from "@workspace/contracts"
import { Effect } from "effect"
import { Command } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { answer, tableOr } from "../output.js"
import { limit } from "../params.js"

// `kiln activity list`.

function activitySource({ actor, source }: typeof CliActivityEntry.Type) {
  // As in Hearth, an event without a person has no Web or CLI caller.
  if (actor.id === "system") return "Kiln system"
  if (source === "cli") return "CLI"
  return source === "web" ? "Web" : source
}

const list = Command.make(
  "list",
  { limit: limit(100, 2_000) },
  asking(({ limit }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.activity.list({
        query: { limit },
      })
      return answer(found, ({ entries }) =>
        tableOr(
          "No activity found.",
          ["TIME", "ACTOR", "ACTION", "TARGET", "RELAY", "SOURCE"],
          entries.map((entry) => [
            new Date(entry.occurredAt).toISOString(),
            entry.actor.email ?? entry.actor.name,
            entry.label,
            entry.target?.name ?? "-",
            entry.relay.name,
            activitySource(entry),
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("Show recent activity you can see"))

export const activity = Command.make("activity").pipe(
  Command.withDescription("What happened lately, and who did it"),
  Command.withSubcommands([list])
)

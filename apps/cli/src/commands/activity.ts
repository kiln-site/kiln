import { Effect } from "effect"
import { Command } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { answer, tableOr } from "../output.js"
import { limit } from "../params.js"

// `kiln activity list`.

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
            entry.source,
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

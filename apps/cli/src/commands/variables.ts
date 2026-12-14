import { Effect } from "effect"
import { Command } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { answer, tableOr } from "../output.js"

function notePreview(notes: string | null) {
  const text = (notes ?? "").replace(/\p{Cc}/gu, " ")
  const characters = Array.from(text)
  return characters.length > 60 ? characters.slice(0, 59).join("") + "…" : text
}

const list = Command.make(
  "list",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const listed = yield* api.variables.list()
      return answer(listed, ({ variables }) =>
        tableOr(
          "No saved variables.",
          ["REFERENCE", "SCOPE", "ID", "NOTES"],
          variables.map(({ reference, scope, id, notes }) => [
            reference,
            scope.label.replace(/\p{Cc}/gu, " "),
            id,
            notePreview(notes),
          ])
        )
      )
    })
  )
).pipe(
  Command.withDescription(
    "List saved variables with their scopes, references, IDs and notes. Use --json for full notes. Values stay hidden. Use --shared-variable NAME=ID when creating an App. App-scoped variables belong to that App alone."
  )
)

export const variables = Command.make("variables").pipe(
  Command.withDescription("Saved variables available to your account"),
  Command.withSubcommands([list])
)

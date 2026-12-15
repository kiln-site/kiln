import { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { asking, Hearth } from "../api.js"
import { answer, line, tableOr } from "../output.js"
import { instanceId } from "../params.js"

const name = Argument.String("name").pipe(Argument.withDescription("Tag name"))
const list = Command.make(
  "list",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      return answer(yield* api.instances.tags({}), ({ tags }) =>
        tableOr(
          "No tags found.",
          ["TAG", "INSTANCES"],
          tags.map((t) => [t.name, String(t.members.length)])
        )
      )
    })
  )
).pipe(
  Command.withDescription("List tags and the number of matching instances")
)

const create = Command.make(
  "create",
  { name },
  asking(({ name }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      return answer(
        yield* api.instances.tag({
          payload: { name, action: "create", instances: [] },
        }),
        () => line("Created " + name + ".")
      )
    })
  )
).pipe(Command.withDescription("Create an empty tag"))

const assign = (action: "add" | "remove") =>
  Command.make(
    action,
    { name, instances: instanceId.pipe(Argument.between(1, 256)) },
    asking(({ name, instances }) =>
      Effect.gen(function* () {
        const { api } = yield* Hearth
        return answer(
          yield* api.instances.tag({ payload: { name, action, instances } }),
          () => line("Updated " + name + ".")
        )
      })
    )
  ).pipe(
    Command.withDescription(
      action === "add"
        ? "Apply a tag to instances"
        : "Remove a tag from instances"
    )
  )

export const tags = Command.make("tags").pipe(Command.withSubcommands([list]))
export const tag = Command.make("tag").pipe(
  Command.withSubcommands([create, assign("add"), assign("remove")])
)

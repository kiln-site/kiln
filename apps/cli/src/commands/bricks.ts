import {
  CliSourceId,
  ResourceKind,
  type CliInstallableBrick,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { commandError, exitCodes } from "../errors.js"
import { noun } from "../kinds.js"
import { answer, line, lines, table, tableOr } from "../output.js"

// What instances are created from: `kiln bricks list`, and the GitHub
// sources an App's repository is read through, `kiln sources list|repos`.

type Brick = typeof CliInstallableBrick.Type
type BrickInput = Brick["inputs"][number]

// Each Brick as a block: its ID and name, what it is, and every input
// `--variable` can set, so a person can write the create command from it.
function describeBricks(bricks: ReadonlyArray<Brick>): string {
  const shared = new Set(
    bricks
      .filter((brick, index) =>
        bricks.some((other, at) => at !== index && other.id === brick.id)
      )
      .map((brick) => brick.id)
  )
  return bricks
    .map((brick) =>
      [
        line(`${brick.id}  ${brick.name} (${noun(brick.kind)})`),
        ...(brick.description ? [line(`  ${brick.description}`)] : []),
        // An ID several catalogs give is named by its address instead.
        ...(shared.has(brick.id) ? [line(`  Source: ${brick.source}`)] : []),
        brick.inputs.length === 0
          ? line("  No inputs.")
          : indent(
              table(
                // A default can be long, so it ends the row, unpadded.
                ["INPUT", "LABEL", "TYPE", "REQUIRED", "OPTIONS", "DEFAULT"],
                brick.inputs.map(inputRow)
              ) + inputNotes(brick.inputs)
            ),
      ].join("")
    )
    .join(line())
}

const inputRow = (input: BrickInput) => [
  input.key,
  input.label,
  input.type,
  input.required ? "yes" : "no",
  input.options?.join(", ") ?? "-",
  input.default === undefined ? "-" : String(input.default),
]

/** What a form says beside its inputs, a line to each that says anything. */
export const inputNotes = (
  inputs: ReadonlyArray<Pick<BrickInput, "help" | "key" | "warning">>
) =>
  lines(
    inputs.flatMap(({ help, key, warning }) =>
      help === undefined && warning === undefined
        ? []
        : [`${key}: ${[help, warning].filter(Boolean).join(" ")}`]
    )
  )

const indent = (text: string) => text.replace(/^(?=.)/gmu, "  ")

const bricksList = Command.make(
  "list",
  {
    kind: Flag.Literals("kind", ResourceKind.literals).pipe(
      Flag.withDescription("Only Bricks of this kind: server, app or database"),
      Flag.optional
    ),
  },
  asking(({ kind }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.bricks.list({
        query: Option.match(kind, {
          onNone: () => ({}),
          onSome: (only) => ({ kind: only }),
        }),
      })
      return answer(found, ({ bricks }) =>
        bricks.length === 0 ? line("No Bricks found.") : describeBricks(bricks)
      )
    })
  )
).pipe(
  Command.withShortDescription(
    "List the Bricks you can create from, with the variables each takes"
  ),
  Command.withDescription(
    "List the Bricks you can create from, with the variables each takes. Set them when you create with --variable, or with --variable-file for a secret."
  )
)

export const bricks = Command.make("bricks").pipe(
  Command.withDescription(
    "What game servers, Apps and databases are made from"
  ),
  Command.withSubcommands([bricksList])
)

const sourcesList = Command.make(
  "list",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.sources.list()
      return answer(found, ({ sources }) =>
        tableOr(
          "No GitHub sources are connected.",
          ["ACCOUNT", "USABLE", "ID"],
          sources.map((source) => [
            source.account ?? "-",
            source.usable ? "yes" : "no",
            source.id,
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("List your GitHub sources"))

const isSourceId = Schema.is(CliSourceId)

// The source a command reads through when it names none: as Hearth picks
// for `kiln apps create --repo`, the caller's own one that can read
// repositories. With none, or several, the person names one.
const onlyUsableSource = Effect.gen(function* () {
  const { api } = yield* Hearth
  const { sources: listed } = yield* api.sources.list()
  const usable = listed.filter((source) => source.usable && source.mine)
  const [only] = usable
  if (only && usable.length === 1) return only.id
  if (only === undefined) {
    return yield* commandError({
      code: "not_found",
      message: "No GitHub source of yours can read repositories.",
      hint: "Add one under Sources in Hearth, or name another's with its ID from `kiln sources list`.",
    })
  }
  return yield* commandError({
    code: "invalid_arguments",
    exitCode: exitCodes.usage,
    message: `${usable.length} GitHub sources of yours can read repositories; name the one to read through.`,
    // Each command on a line of its own, so it pastes into any shell.
    hint: [
      "Run the one for the account to read through:",
      ...usable.flatMap((source) => [
        `  ${source.account ?? "Unnamed account"}:`,
        `    kiln sources repos ${source.id}`,
      ]),
    ].join("\n"),
  })
})

const repositories = Command.make(
  "repos",
  {
    id: Argument.String("source-id").pipe(
      Argument.withDescription(
        "The source's ID; your one usable source when left out"
      ),
      Argument.filter(
        isSourceId,
        () => "a source's ID. Run `kiln sources list` to find it"
      ),
      Argument.optional
    ),
  },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const source = Option.isSome(id) ? id.value : yield* onlyUsableSource
      const found = yield* api.sources.repositories({
        params: { id: source },
      })
      return answer(found, ({ repositories }) =>
        tableOr(
          "No repositories found.",
          ["NAME", "DEFAULT BRANCH", "PRIVATE"],
          repositories.map((repository) => [
            repository.name,
            repository.defaultBranch,
            repository.private ? "yes" : "no",
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("List the repositories a source can read"))

export const sources = Command.make("sources").pipe(
  Command.withDescription(
    "The GitHub sources an App's repository is read through"
  ),
  Command.withSubcommands([sourcesList, repositories])
)

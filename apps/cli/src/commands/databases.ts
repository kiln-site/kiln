import { isInstanceId, type CliDatabaseConnections } from "@workspace/contracts"
import { Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { databaseFlag } from "../inputs.js"
import { noun, wrongKind } from "../kinds.js"
import { answer, line, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"

// What only a database has: the game servers, Apps and other databases on
// its Relay that it is connected to, changed from the database's side as
// its Network page changes them.

type Connections = typeof CliDatabaseConnections.Type
type Connection = Connections["connections"][number]

const memberId = Argument.String("instance-id").pipe(
  Argument.withDescription(
    "The 12-character ID of a game server, an App or another database on the database's Relay"
  ),
  Argument.filter(
    (value: string) => isInstanceId(value),
    () =>
      "an instance's full 12-character ID, such as a7c39f204bd1. Run `kiln list` to find it"
  )
)

// When one that hasn't joined does.
const joins: Record<Connection["kind"], string> = {
  server: "when it next starts or restarts",
  app: "on its next deploy",
  database: "when it next starts or restarts",
}

const named = (connection: Connection) =>
  `${noun(connection.kind)} ${connection.name} (${connection.id})`

/** `kiln database connections <id>`. */
export const connections = Command.make(
  "connections",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.databases.connections({ params: { id } })
      return answer(found, ({ connections: connected }) =>
        // Only those the caller may read are listed, so none listed says
        // nothing of the rest.
        tableOr(
          "No visible connections.",
          ["KIND", "ID", "NAME", "JOINED"],
          connected.map((connection) => [
            noun(connection.kind),
            connection.id,
            connection.name,
            connection.joined ? "yes" : `no, joins ${joins[connection.kind]}`,
          ])
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("List what a database is connected to"),
  Command.withDescription(
    "List the game servers, Apps and other databases connected to a database, among those you may see, and whether each has joined its network. It takes the database's network permission."
  )
)

const change = (verb: "connect" | "disconnect") =>
  Command.make(
    verb,
    { id: instanceId, member: memberId },
    asking(({ id, member }) =>
      Effect.gen(function* () {
        const { api } = yield* Hearth
        const request = { params: { id, memberId: member } }
        const changed = yield* (
          verb === "connect"
            ? api.databases.connect(request)
            : api.databases.disconnect(request)
        ).pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(changed, (database) => {
          const connection = database.connections.find(
            (candidate) => candidate.id === member
          )
          if (verb === "disconnect")
            return line(`Disconnected ${member} from ${database.name}.`)
          if (!connection)
            return line(`Connected ${member} to ${database.name}.`)
          return lines([
            `Connected ${named(connection)} to ${database.name}.`,
            connection.joined
              ? "It is on the database's network now."
              : `It joins the database's network ${joins[connection.kind]}.`,
          ])
        })
      })
    )
  )

/** `kiln database connect <id> <instance-id>`. */
export const connect = change("connect").pipe(
  Command.withShortDescription(
    "Connect a game server, an App or a database to a database"
  ),
  Command.withDescription(
    "Connect a game server, an App or another database on the same Relay to a database, as its Network page does. Its containers join the database's network at once; one without them yet joins when it next deploys (an App) or starts (a game server or a database), and the answer says which. It takes the database's network permission and the other instance's own."
  ),
  Command.withExamples([
    {
      command: "kiln database connect <database-id> <app-id>",
      description: "Let an App reach a database",
    },
  ])
)

/** `kiln database disconnect <id> <instance-id>`. */
export const disconnect = change("disconnect").pipe(
  Command.withShortDescription("Disconnect something from a database"),
  Command.withDescription(
    "Disconnect a game server, an App or another database from a database, at once and without asking. It leaves the database's private network."
  )
)

const flagLines = (flags: ReadonlyArray<string>) =>
  flags.length === 0 ? ["None: its server starts with its defaults."] : flags

/** `kiln database flags <id> [--flag=<argument>]... [--clear]`. */
export const flags = Command.make(
  "flags",
  {
    id: instanceId,
    flag: databaseFlag,
    clear: Flag.Boolean("clear").pipe(
      Flag.withDescription("Start its server without flags"),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
  },
  asking(({ clear, flag, id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      if (clear && flag.length > 0) {
        return yield* usageError("Pass --flag or --clear, not both.")
      }
      if (!clear && flag.length === 0) {
        const found = yield* api.instances.info({
          params: { id },
          query: { storage: "skip" },
        })
        if (found.kind !== "database") {
          return yield* wrongKind(found, "database", "flags")
        }
        return answer({ id, flags: found.flags }, (database) =>
          lines(flagLines(database.flags))
        )
      }
      const changed = yield* api.databases
        .flags({ params: { id }, payload: { flags: clear ? [] : flag } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(changed, (database) =>
        lines([
          `Deployed ${database.name} again with ${database.flags.length === 0 ? "no flags" : "its new flags"}.`,
          ...flagLines(database.flags),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription(
    "Show or change what a database's server starts with"
  ),
  Command.withDescription(
    "Show the flags a database's server starts with, after its Brick's own command, or change them: each --flag is one argument, in order, and the first starts with a dash. Changing them deploys the database again over the same data; if its server doesn't get ready with them, it is put back with the flags it had. It takes the database's deploy permission."
  ),
  Command.withExamples([
    {
      command:
        "kiln database flags <database-id> --flag=--sql-mode=NO_ENGINE_SUBSTITUTION --flag=--character-set-server=utf8mb4",
      description: "Run MySQL with a laxer SQL mode and utf8mb4",
    },
    {
      command:
        "kiln database flags <database-id> --flag=-c --flag=max_connections=200",
      description: "Raise Postgres's connection limit",
    },
    {
      command: "kiln database flags <database-id> --clear",
      description: "Start it with its defaults again",
    },
  ])
)

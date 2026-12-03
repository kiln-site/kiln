import { isInstanceId, type CliDatabaseConnections } from "@workspace/contracts"
import { Effect } from "effect"
import { Argument, Command } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { noun } from "../kinds.js"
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

import {
  CliPortName,
  MAXIMUM_PORT_NAME_LENGTH,
  type CliPort,
  type CliPortChange,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { answer, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"
import { stateLine } from "./verbs.js"

// `kiln server ports list|add|update|remove <id>`: a game server's ports,
// as its Network page changes them. Hearth decides what each kind of port
// allows; the CLI names one by its allocation ID or its name.

const isPortName = Schema.is(CliPortName)

// As its Relay keeps a port's name: trimmed, up to 32 characters.
const isPortLabel = (value: string) => {
  const trimmed = value.trim()
  return trimmed.length >= 1 && trimmed.length <= MAXIMUM_PORT_NAME_LENGTH
}

const portNumber = (value: number) =>
  Number.isInteger(value) && value >= 1 && value <= 65_535

const port = Argument.String("port").pipe(
  Argument.withDescription(
    "The port's ID (primary, brick-…, or 8 hex digits), or its name where only one has it, as `kiln server ports list` shows them"
  ),
  Argument.filter(isPortName, () => "a port's ID or name")
)

const portFlag = (name: string, description: string) =>
  Flag.Int(name).pipe(
    Flag.withDescription(description),
    Flag.filter(portNumber, () => "a port from 1 to 65535")
  )

const nameFlag = Flag.String("name").pipe(
  Flag.filter(isPortLabel, () => "a name of up to 32 characters")
)

const protocolFlag = Flag.Literals("protocol", ["tcp", "udp", "both"]).pipe(
  Flag.withDescription("tcp, udp or both")
)

const publicFlag = portFlag(
  "public",
  "The public port players connect to; picked by the Relay when left out. Choosing one needs the public port permission"
).pipe(Flag.optional)

const some = <A>(key: string, value: Option.Option<A>) =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (it) => ({ [key]: it }),
  })

const protocols: Record<NonNullable<CliPort["protocol"]>, string> = {
  tcp: "TCP",
  udp: "UDP",
  both: "TCP + UDP",
}

// "Voice chat (0000abcd): 24454/UDP, public 30001 at play.example.com:30001".
function describe(port: CliPort): string {
  const inside =
    port.internalPort === null
      ? "not configured"
      : `${port.internalPort}${port.protocol ? `/${protocols[port.protocol]}` : ""}`
  const outside =
    port.externalPort === null
      ? ""
      : `, public ${port.externalPort}${port.address ? ` at ${port.address}` : ""}`
  return `${port.name === null ? port.id : `${port.name} (${port.id})`}: ${inside}${outside}`
}

// A change the running game server restarted for says so. The game port
// assigned while it ran opens once it restarts, which is left to whoever
// asked, as the page leaves it.
function changeLines(
  done: string,
  id: string,
  change: CliPortChange
): Array<string> {
  return [
    `${done}.${stateLine(change.instance)}`,
    ...(change.restarting
      ? ["The game server is restarting to apply the change."]
      : []),
    ...(change.restartRequired
      ? [
          `Restart the game server when you are ready to apply it: kiln server power ${id} restart`,
        ]
      : []),
  ]
}

const changeOf = (verb: string, change: CliPortChange) =>
  `${verb}${change.port ? ` ${describe(change.port)}` : ""}`

const list = Command.make(
  "list",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.ports.list({ params: { id } })
      return answer(found, ({ ports }) =>
        tableOr(
          "No ports.",
          [
            "ID",
            "NAME",
            "KIND",
            "INTERNAL",
            "PUBLIC",
            "PROTOCOL",
            "ADDRESS",
            "STATUS",
          ],
          ports.map((each) => [
            each.id,
            each.name ?? "-",
            each.kind,
            each.internalPort === null ? "-" : String(each.internalPort),
            each.externalPort === null ? "-" : String(each.externalPort),
            each.protocol ?? "-",
            each.address ?? "-",
            each.status,
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("List a game server's ports"))

const add = Command.make(
  "add",
  {
    id: instanceId,
    name: nameFlag.pipe(Flag.withDescription("The port's name")),
    internal: portFlag(
      "internal",
      "The port inside the game server's container"
    ),
    protocol: protocolFlag.pipe(Flag.withDefault("tcp" as const)),
    public: publicFlag,
  },
  asking((input) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const added = yield* api.ports
        .add({
          params: { id: input.id },
          payload: {
            name: input.name,
            internalPort: input.internal,
            protocol: input.protocol,
            ...some("externalPort", input.public),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(added, (change) =>
        lines(changeLines(changeOf("Added", change), input.id, change))
      )
    })
  )
).pipe(
  Command.withShortDescription("Add a port to a game server"),
  Command.withDescription(
    "Add a port to a game server. Its public port is the one --public asks for, or one the Relay picks. A running game server restarts to open it."
  ),
  Command.withExamples([
    {
      command:
        "kiln server ports add <server-id> --name 'Voice chat' --internal 24454 --protocol udp",
      description: "A port the Relay picks a public port for",
    },
    {
      command:
        "kiln server ports add <server-id> --name Map --internal 8100 --public 30100",
      description: "At a public port you choose",
    },
  ])
)

const update = Command.make(
  "update",
  {
    id: instanceId,
    port,
    name: nameFlag.pipe(
      Flag.withDescription(
        "Its new name; the game port's stays Default Server"
      ),
      Flag.optional
    ),
    internal: portFlag(
      "internal",
      "The port inside the game server's container"
    ).pipe(Flag.optional),
    protocol: protocolFlag.pipe(Flag.optional),
    public: portFlag(
      "public",
      "The game port's new public port, which needs the public port permission; no other port's moves"
    ).pipe(Flag.optional),
  },
  asking((input) =>
    Effect.gen(function* () {
      const payload = {
        ...some("name", input.name),
        ...some("internalPort", input.internal),
        ...some("protocol", input.protocol),
        ...some("externalPort", input.public),
      }
      if (Object.keys(payload).length === 0) {
        return yield* usageError(
          "Pass --name, --internal, --protocol or --public."
        )
      }
      const { api } = yield* Hearth
      const updated = yield* api.ports
        .update({ params: { id: input.id, port: input.port }, payload })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(updated, (change) =>
        lines(
          changeLines(
            change.changed
              ? changeOf("Updated", change)
              : changeOf("Already as asked:", change),
            input.id,
            change
          )
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("Change one of a game server's ports"),
  Command.withDescription(
    "Change one of a game server's ports, keeping what isn't given. Only the game port's public port can move, and it keeps its name. A game server without a game port is given one: the Relay picks its public port, and one given while the server runs opens when it next restarts. Otherwise a running game server restarts to apply the change."
  ),
  Command.withExamples([
    {
      command: "kiln server ports update <server-id> primary --public 25566",
      description: "Move the game port's public port",
    },
    {
      command:
        "kiln server ports update <server-id> 'Voice chat' --protocol both",
      description: "Change a port named Voice chat",
    },
  ])
)

const remove = Command.make(
  "remove",
  { id: instanceId, port },
  asking(({ id, port: named }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const removed = yield* api.ports
        .remove({ params: { id, port: named } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(removed, (change) =>
        lines(changeLines(`Removed port ${named}`, id, change))
      )
    })
  )
).pipe(
  Command.withShortDescription("Remove a port added to a game server"),
  Command.withDescription(
    "Remove a port added to a game server, at once and without asking; a running game server restarts without it. Its game port and the ports its Brick opens can't be removed."
  )
)

/** `kiln server ports ...`. */
export const ports = Command.make("ports").pipe(
  Command.withDescription(
    "A game server's ports: its game port, its Brick's, and those added to it"
  ),
  Command.withSubcommands([list, add, update, remove])
)

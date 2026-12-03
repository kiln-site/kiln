import {
  CliPortName,
  CliPortProtocol,
  CliPortRequest,
  MAXIMUM_PORT_NAME_LENGTH,
  type CliPort,
  type CliPortChange,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { aNoun, type InstanceKind } from "../kinds.js"
import { answer, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"
import { deployHint } from "./apps.js"
import { expectKind } from "./instances.js"
import { stateLine } from "./verbs.js"

// `kiln ports list|add|update|remove <id>`: any instance's ports, by its ID
// alone, as its Network page changes them; `kiln server ports` and
// `kiln app ports` are the same with the kind checked. Hearth decides what
// each kind's port takes and refuses the rest, a kind without ports of its
// own too: the CLI sends what was asked.

/** The kinds whose noun offers `ports`. */
export type PortKind = Extract<InstanceKind, "server" | "app">

const isPortNumber = Schema.is(CliPortRequest.fields.internalPort)
const isPortLabel = Schema.is(CliPortRequest.fields.name.schema)
const isPortName = Schema.is(CliPortName)

const portExpectation = "a port from 1 to 65535"

// "kiln ports", "kiln app ports": how this command's examples start.
const command = (kind: PortKind | undefined) =>
  kind === undefined ? "kiln ports" : `kiln ${kind} ports`

// "an instance's" for the generic command, "a game server's" for a kind's.
const subject = (kind: PortKind | undefined) =>
  kind === undefined ? "an instance" : aNoun(kind)

const port = (kind: PortKind | undefined) =>
  Argument.String("port").pipe(
    Argument.withDescription(
      `A game server's port by its ID (primary, brick-…, or 8 hex digits) or its name where only one has it; an App's by its public port and protocol (8080-tcp), or its public port alone. As \`${command(kind)} list\` shows them`
    ),
    Argument.filter(isPortName, () => "a port's ID or name")
  )

const portFlag = (name: string, description: string) =>
  Flag.Int(name).pipe(
    Flag.withDescription(description),
    Flag.filter(isPortNumber, () => portExpectation)
  )

const nameFlag = (description: string) =>
  Flag.String("name").pipe(
    Flag.withDescription(description),
    Flag.filter(
      isPortLabel,
      () => `a name of up to ${MAXIMUM_PORT_NAME_LENGTH} characters`
    ),
    Flag.optional
  )

const protocolFlag = Flag.Literals("protocol", CliPortProtocol.literals).pipe(
  Flag.withDescription(
    "tcp, udp or both for a game server's; tcp or udp for an App's"
  ),
  Flag.optional
)

const some = <A>(key: string, value: Option.Option<A>) =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (it) => ({ [key]: it }),
  })

const protocols: Record<typeof CliPortProtocol.Type, string> = {
  tcp: "TCP",
  udp: "UDP",
  both: "TCP + UDP",
}

// "Voice chat (0000abcd): 24454/UDP, public 30001 at play.example.com:30001";
// an App's "8080-tcp: 80/TCP, public 8080".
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

// What is left to do, as Hearth answers it. A running game server restarts
// for most changes; a game port assigned while it ran opens once it
// restarts, which is left to whoever asked, as the page leaves it. An App
// publishes its ports as saved when it next deploys.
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
    ...(change.deployRequired ? [deployHint(id)] : []),
  ]
}

const changeOf = (verb: string, change: CliPortChange) =>
  `${verb}${change.port ? ` ${describe(change.port)}` : ""}`

// Each example says which kind it is for, and a kind's command shows only
// its own.
const examples = (
  kind: PortKind | undefined,
  each: ReadonlyArray<{
    readonly kind: PortKind
    readonly args: string
    readonly description: string
  }>
) =>
  Command.withExamples(
    each
      .filter((example) => kind === undefined || example.kind === kind)
      .map((example) => ({
        command: `${command(kind)} ${example.args}`,
        description: example.description,
      }))
  )

const list = (kind: PortKind | undefined) =>
  Command.make(
    "list",
    { id: instanceId },
    asking(({ id }) =>
      Effect.gen(function* () {
        yield* expectKind(id, kind, "ports list")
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
  ).pipe(Command.withDescription(`List ${subject(kind)}'s ports`))

const add = (kind: PortKind | undefined) =>
  Command.make(
    "add",
    {
      id: instanceId,
      name: nameFlag(
        "The port's name, which a game server's needs; an App's has none"
      ),
      internal: portFlag("internal", "The port inside the container"),
      protocol: protocolFlag,
      public: portFlag(
        "public",
        "The public port: a game server's is picked by its Relay when left out, and choosing one needs the public port permission; an App's is its internal port when left out"
      ).pipe(Flag.optional),
    },
    asking((input) =>
      Effect.gen(function* () {
        yield* expectKind(input.id, kind, "ports add")
        const { api } = yield* Hearth
        const added = yield* api.ports
          .add({
            params: { id: input.id },
            payload: {
              internalPort: input.internal,
              ...some("name", input.name),
              ...some("protocol", input.protocol),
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
    Command.withShortDescription(`Add a port to ${subject(kind)}`),
    Command.withDescription(
      `Add a port to ${subject(kind)}, TCP unless --protocol says otherwise. A game server's is named, at the public port --public asks for or one its Relay picks, and a running game server restarts to open it. An App's has no name, is TCP or UDP, and is published on --public or its internal port when the App next deploys. Hearth refuses what the instance's kind doesn't take, and a kind without ports of its own.`
    ),
    examples(kind, [
      {
        kind: "server",
        args: "add <server-id> --name 'Voice chat' --internal 24454 --protocol udp",
        description: "A game server's port the Relay picks a public port for",
      },
      {
        kind: "server",
        args: "add <server-id> --name Map --internal 8100 --public 30100",
        description: "At a public port you choose",
      },
      {
        kind: "app",
        args: "add <app-id> --internal 80 --public 8080",
        description: "Publish an App's port 80 on its Relay's port 8080",
      },
    ])
  )

const update = (kind: PortKind | undefined) =>
  Command.make(
    "update",
    {
      id: instanceId,
      port: port(kind),
      name: nameFlag(
        "A game server's port's new name; the game port's stays Default Server"
      ),
      internal: portFlag("internal", "The port inside the container").pipe(
        Flag.optional
      ),
      protocol: protocolFlag,
      public: portFlag(
        "public",
        "A new public port: an App's, or a game server's game port's, which needs the public port permission; a game server's other ports keep theirs"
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
        yield* expectKind(input.id, kind, "ports update")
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
    Command.withShortDescription(`Change one of ${subject(kind)}'s ports`),
    Command.withDescription(
      `Change one of ${subject(kind)}'s ports, keeping what isn't given; one left as it was saves nothing. Of a game server's, only the game port's public port moves, and it keeps its name; a game server without a game port is given one, whose public port the Relay picks and which opens when it next restarts if it runs. Otherwise a running game server restarts to apply the change. An App's port has no name, and the change takes effect when the App next deploys.`
    ),
    examples(kind, [
      {
        kind: "server",
        args: "update <server-id> primary --public 25566",
        description: "Move a game server's game port's public port",
      },
      {
        kind: "server",
        args: "update <server-id> 'Voice chat' --protocol both",
        description: "Change a port named Voice chat",
      },
      {
        kind: "app",
        args: "update <app-id> 8080-tcp --internal 3000",
        description: "Publish an App's port 3000 on 8080 instead",
      },
    ])
  )

const remove = (kind: PortKind | undefined) =>
  Command.make(
    "remove",
    { id: instanceId, port: port(kind) },
    asking(({ id, port: named }) =>
      Effect.gen(function* () {
        yield* expectKind(id, kind, "ports remove")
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
    Command.withShortDescription(`Remove one of ${subject(kind)}'s ports`),
    Command.withDescription(
      `Remove one of ${subject(kind)}'s ports, at once and without asking. Of a game server's, only a port added to it is removed, and a running game server restarts without it. An App stops publishing it when it next deploys.`
    )
  )

/** `kiln ports ...`, and `kiln <kind> ports` with the kind checked. */
export const ports = (kind?: PortKind) =>
  Command.make("ports").pipe(
    Command.withDescription(
      kind === "server"
        ? "A game server's ports: its game port, its Brick's, and those added to it"
        : kind === "app"
          ? "The ports an App publishes on its Relay"
          : "An instance's ports: a game server's, or those an App publishes"
    ),
    Command.withSubcommands([list(kind), add(kind), update(kind), remove(kind)])
  )

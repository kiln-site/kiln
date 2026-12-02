import {
  CliDomainHostname,
  CliDomainPath,
  CliDomainRequest,
  NO_ROUTE_PATH,
  type CliDomain,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { answer, line, lines, tableOr } from "../output.js"
import { instanceId } from "../params.js"

// `kiln domains list|add|remove|primary <id>`: a game server's, an App's or
// a database's domains, by the instance's ID alone. Hearth decides what
// each kind's domain is; the CLI names one by its hostname, and by its path
// where several web routes share it.

type Domain = typeof CliDomain.Type

const uses: Record<Domain["use"], string> = {
  join: "join address",
  web: "web route",
  database: "public name",
}

const isHostname = Schema.is(CliDomainHostname)
const isPath = Schema.is(CliDomainPath)
const isService = Schema.is(CliDomainRequest.fields.service.schema)

const hostnameExpectation = "a hostname, such as play.example.com"

const hostname = Argument.String("hostname").pipe(
  Argument.withDescription(
    "The domain's hostname, as `kiln domains list` shows it"
  ),
  Argument.filter(isHostname, () => hostnameExpectation)
)

const pathFlag = (description: string) =>
  Flag.String("path").pipe(
    Flag.withDescription(description),
    Flag.filter(isPath, () => "a path of 1 to 256 characters, such as /api"),
    Flag.optional
  )

const whichPath = pathFlag(
  `The web route's path, where several answer on the hostname; ${NO_ROUTE_PATH} for the one with no path`
)

// As a route is written after its hostname: nothing for the one with no
// path, however it was named.
const routePath = (path: Option.Option<string>) =>
  Option.match(path, {
    onNone: () => "",
    onSome: (at) => (at === NO_ROUTE_PATH ? "" : at),
  })

const query = (path: Option.Option<string>) =>
  Option.match(path, { onNone: () => ({}), onSome: (at) => ({ path: at }) })

// "web route shop.example.com/api to port 3000 of web".
function describe(domain: Domain): string {
  const at = `${domain.hostname}${domain.path ?? ""}`
  const target =
    domain.use === "join" || domain.port === null
      ? ""
      : domain.use === "database"
        ? ` on port ${domain.port}`
        : ` to port ${domain.port}${domain.service ? ` of ${domain.service}` : ""}`
  return `${uses[domain.use]} ${at}${target}`
}

// Where its DNS stands, when Hearth says.
function statusLines(domain: Domain): Array<string> {
  return [
    ...(domain.status ? [`Status: ${domain.status}`] : []),
    ...(domain.error ? [`Error: ${domain.error}`] : []),
  ]
}

const list = Command.make(
  "list",
  { id: instanceId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.domains.list({ params: { id } })
      return answer(found, ({ domains }) =>
        tableOr(
          "No domains.",
          [
            "HOSTNAME",
            "USE",
            "PRIMARY",
            "PORT",
            "SERVICE",
            "PATH",
            "STATUS",
            "ERROR",
          ],
          domains.map((domain) => [
            domain.hostname,
            domain.use,
            domain.primary ? "*" : "",
            domain.port === null ? "-" : String(domain.port),
            domain.service ?? "-",
            domain.path ?? "-",
            domain.status ?? "-",
            domain.error ?? "",
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("List an instance's domains"))

const add = Command.make(
  "add",
  {
    id: instanceId,
    hostname: Argument.String("hostname").pipe(
      Argument.withDescription(
        "The hostname; generated for a game server's join address or a database's name when left out"
      ),
      Argument.filter(isHostname, () => hostnameExpectation),
      Argument.optional
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription(
        "A web route's target port (on a game server, makes it a web route), or a database's public port, which its first name needs"
      ),
      Flag.filter(
        (port: number) => port >= 1 && port <= 65_535,
        () => "a port from 1 to 65535"
      ),
      Flag.optional
    ),
    service: Flag.String("service").pipe(
      Flag.withDescription(
        "The App service a web route reaches; its one service when left out"
      ),
      Flag.filter(isService, () => "a Compose service's name"),
      Flag.optional
    ),
    path: pathFlag("The path a web route answers on; every path when left out"),
    primary: Flag.Boolean("primary").pipe(
      Flag.withDescription("Make it the App's primary address"),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const added = yield* api.domains
        .add({
          params: { id: input.id },
          payload: {
            ...Option.match(input.hostname, {
              onNone: () => ({}),
              onSome: (hostname) => ({ hostname }),
            }),
            ...Option.match(input.port, {
              onNone: () => ({}),
              onSome: (port) => ({ port }),
            }),
            ...Option.match(input.service, {
              onNone: () => ({}),
              onSome: (service) => ({ service }),
            }),
            ...query(input.path),
            ...(input.primary ? { primary: true } : {}),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(added, (domain) =>
        lines([
          `Added ${describe(domain)}.`,
          ...(domain.primary ? ["It is the primary address."] : []),
          ...statusLines(domain),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Add a domain to an instance"),
  Command.withDescription(
    "Add a domain. A game server's is a join address under a vanity domain it may use, generated when the hostname is left out, or with --port a web route. An App's is a web route to --port, reaching its one service unless --service names one. A database's is a public name, generated when left out; its first opens it to the internet at --port."
  ),
  Command.withExamples([
    {
      command: "kiln domains add <server-id> play.example.com",
      description: "A game server's join address",
    },
    {
      command: "kiln domains add <server-id> map.example.com --port 8100",
      description: "A web route to a game server's port",
    },
    {
      command:
        "kiln domains add <app-id> shop.example.com --port 3000 --primary",
      description: "An App's web route, made its primary address",
    },
    {
      command: "kiln domains add <database-id> --port 5432",
      description: "Open a database at a generated name",
    },
  ])
)

const remove = Command.make(
  "remove",
  { id: instanceId, hostname, path: whichPath },
  asking(({ hostname, id, path }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const removed = yield* api.domains
        .remove({ params: { id, hostname }, query: query(path) })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(removed, () =>
        line(`Removed ${hostname}${routePath(path)}.`)
      )
    })
  )
).pipe(
  Command.withShortDescription("Remove one of an instance's domains"),
  Command.withDescription(
    "Remove a domain, at once and without asking. A join address stops working immediately. Removing a database's last public name closes the database to the internet. Where several web routes answer on the hostname, name one with --path: its path, or none for the one with no path."
  )
)

const primary = Command.make(
  "primary",
  { id: instanceId, hostname, path: whichPath },
  asking(({ hostname, id, path }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const starred = yield* api.domains
        .primary({ params: { id, hostname }, query: query(path) })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(starred, (domain) =>
        lines([
          `${domain.hostname}${domain.path ?? ""} is now the primary address.`,
          ...statusLines(domain),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Make a domain the instance's primary address"),
  Command.withDescription(
    "Make a domain the instance's primary address: a game server's join address or an App's web route. A database has none."
  )
)

export const domains = Command.make("domains").pipe(
  Command.withDescription(
    "An instance's domains: join addresses, web routes and public names"
  ),
  Command.withSubcommands([list, add, remove, primary])
)

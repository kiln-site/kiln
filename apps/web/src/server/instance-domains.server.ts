import {
  APP_SERVICE,
  instanceNouns,
  NO_ROUTE_PATH,
  primaryWebRoute,
  relayInstanceWebRouteInputSchema,
  scopeType,
  type RelayInstanceWebRouteInput,
  type ResourceKind,
} from "@workspace/contracts"
import { Effect } from "effect"
import type { z } from "zod"

import {
  listInstanceGameAddressesEffect,
  listResourceWebHostnamesEffect,
  type Address,
  type WebHostnameResource,
} from "@/effect/addresses"
import {
  InvalidRequestError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { loadAppConfigEffect } from "@/effect/managed-apps"
import { promiseEffect } from "@/effect/promise"
import type { AppServices } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { vanityLabelSchema } from "@/lib/domain-schemas"
import {
  runOperation,
  type Asker,
  type OperationCaller,
} from "@/operations/operation"
import {
  addInstanceDomain,
  joinVanityDomainsEffect,
  removeInstanceDomain,
  renameInstanceDomain,
} from "@/server/addresses.server"
import {
  addDatabaseName,
  databasePublicPortEffect,
} from "@/server/database-public.server"
import {
  releaseHostname,
  requireResourcePermission,
} from "@/server/web-hostname-access.server"
import {
  addWebRoute,
  findWebRoute,
  getWebRoutesHandler,
  removeWebRoute,
  setPrimaryWebRoute,
  type WebRouteAt,
} from "@/server/web-routes.server"

// An instance's domains, the same way for every kind that has them: one
// verb each, which runs the operation its kind's Network page runs. A game
// server has join addresses and web routes, an App web routes and its own
// generated address, a database its public names. This sits over today's
// operations, not a model of its own (docs/domains.md).

/** One address of an instance, whatever kind it is. */
export interface InstanceDomain {
  readonly hostname: string
  /**
   * A game server's join address, a web route of a game server or an App,
   * or a database's public name.
   */
  readonly use: "join" | "web" | "database"
  /** Its instance's primary address (★); a database has none. */
  readonly primary: boolean
  /** How its DNS stands, where Hearth keeps that for it. */
  readonly status: string | null
  /** A web route's target port, or a database's public port. */
  readonly port: number | null
  /** The service an App's web route reaches. */
  readonly service: string | null
  /** The path a web route answers on; null for every path. */
  readonly path: string | null
  /** Why its DNS last failed, as its row on the Network page says. */
  readonly error: string | null
}

/** An instance with domains: a game server, an App or a database. */
export interface DomainTarget {
  readonly id: string
  readonly kind: ResourceKind
  readonly relayId: string
}

/** What adding a domain asks; each kind takes what fits it. */
export interface AddDomainInput {
  /** Left out, one is generated, where its kind generates one. */
  readonly hostname?: string | undefined
  /** A web route's target port, or the port a database opens at. */
  readonly port?: number | undefined
  /** The service an App's web route reaches. */
  readonly service?: string | undefined
  /** The path a web route answers on. */
  readonly path?: string | undefined
  /** Makes it its instance's primary address. */
  readonly primary?: boolean | undefined
}

type Caller = OperationCaller & { readonly user: AuthenticatedUser }

type Verb<Input, A> = (
  caller: Caller,
  target: DomainTarget,
  input: Input
) => Effect.Effect<A, unknown, AppServices>

/** One kind's domains: who has them answers each verb its own way. */
interface DomainKind {
  readonly list: (
    asker: Asker,
    target: DomainTarget
  ) => Effect.Effect<ReadonlyArray<InstanceDomain>, unknown, AppServices>
  readonly add: Verb<AddDomainInput, InstanceDomain>
  readonly remove: Verb<WebRouteAt, void>
  readonly primary: Verb<WebRouteAt, InstanceDomain>
}

const resourceOf = (target: DomainTarget): WebHostnameResource => ({
  relayId: target.relayId,
  resourceId: target.id,
  resourceType: scopeType(target.kind),
})

const routesResource = (target: DomainTarget & { kind: "app" | "server" }) => ({
  relayId: target.relayId,
  resourceId: target.id,
  resourceType: scopeType(target.kind),
})

const refused = (message: string) =>
  Effect.fail(InvalidRequestError.make({ message }))

// A value as the pages' save takes it, or refused, saying why.
const parse = <A>(schema: z.ZodType<A>, value: unknown) =>
  Effect.suspend(() => {
    const result = schema.safeParse(value)
    return result.success
      ? Effect.succeed(result.data)
      : refused(result.error.issues[0]?.message ?? "That isn't a domain")
  })

// A domain is named as a web route's hostname and path are saved, both
// trimmed and the hostname lowercased, so what's found, changed and
// answered is what's kept.
// A route with no path is named by `NO_ROUTE_PATH`, since leaving the path
// out names only a hostname's one route.
const routeShape = relayInstanceWebRouteInputSchema.shape

const parsedAt = Effect.fnUntraced(function* (at: WebRouteAt) {
  return {
    hostname: yield* parse(routeShape.hostname, at.hostname),
    path:
      at.path === undefined
        ? undefined
        : at.path === NO_ROUTE_PATH
          ? null
          : yield* parse(routeShape.path, at.path),
  }
})

const parsedAdd = Effect.fnUntraced(function* (input: AddDomainInput) {
  return {
    ...input,
    hostname:
      input.hostname === undefined
        ? undefined
        : yield* parse(routeShape.hostname, input.hostname),
    path:
      input.path === undefined
        ? undefined
        : yield* parse(routeShape.path.unwrap(), input.path),
  }
})

const notFound = (hostname: string, target: DomainTarget) =>
  Effect.fail(
    ResourceNotFoundError.make({
      message: `${hostname} isn't one of this ${instanceNouns[target.kind]}'s domains`,
      resource: "domain",
    })
  )

// How its name's DNS stands: a name under a domain managed elsewhere has no
// record of Kiln's, as its row on the Network page says.
const nameStatus = (row: Address) =>
  row.connectionId === null && row.status !== "removing" ? "manual" : row.status

const namesOf = (resource: WebHostnameResource) =>
  listResourceWebHostnamesEffect(resource).pipe(
    Effect.map((rows) => new Map(rows.map((row) => [row.hostname, row])))
  )

const joinDomain = (row: Address): InstanceDomain => ({
  hostname: row.hostname,
  use: "join",
  primary: row.primary,
  status: row.status,
  port: null,
  service: null,
  path: null,
  error: row.lastError,
})

const webDomain = (
  route: {
    hostname: string
    path: string | null
    service?: string | undefined
    targetPort: number | null
  },
  names: ReadonlyMap<string, Address>,
  primary: boolean
): InstanceDomain => {
  const row = names.get(route.hostname)
  return {
    hostname: route.hostname,
    use: "web",
    primary,
    status: row ? nameStatus(row) : null,
    port: route.targetPort,
    service: route.service ?? null,
    path: route.path,
    error: row?.lastError ?? null,
  }
}

// A name an App holds that nothing routes yet, as its own generated
// address is until a route points it somewhere.
const unroutedDomain = (row: Address): InstanceDomain => ({
  hostname: row.hostname,
  use: "web",
  primary: false,
  status: nameStatus(row),
  port: null,
  service: null,
  path: null,
  error: row.lastError,
})

// The App's web route that is its primary address now: the one chosen, or
// the first that serves, unless a tunnel name is.
const primaryRouteId = (state: {
  primaryRouteId: string | null
  primaryTunnelName: unknown
  routes: ReadonlyArray<{ id: string; redirect: unknown }>
}) =>
  state.primaryTunnelName
    ? null
    : (primaryWebRoute(state.routes, state.primaryRouteId)?.id ?? null)

// A web route as the Add Route dialog makes one, to a port.
const webRoute = Effect.fnUntraced(function* (
  target: DomainTarget & { kind: "app" | "server" },
  input: AddDomainInput
) {
  if (input.hostname === undefined) {
    return yield* refused("Name the domain a web route answers on")
  }
  if (input.port === undefined) {
    return yield* refused("Give the port a web route serves")
  }
  if (target.kind === "server" && input.service !== undefined) {
    return yield* refused("A game server's web route reaches no service")
  }
  const service =
    target.kind === "server"
      ? undefined
      : (input.service ?? (yield* defaultService(target)))
  return {
    hostname: input.hostname,
    httpsRedirect: true,
    name: "",
    path: input.path ?? null,
    redirect: null,
    stripPrefix: true,
    targetPort: input.port,
    www: "none",
    ...(service === undefined ? {} : { service }),
  } satisfies RelayInstanceWebRouteInput
})

// The service an App's route reaches when none is named: the one anything
// but Compose runs. A Compose App's are its own to name.
const defaultService = Effect.fnUntraced(function* (target: DomainTarget) {
  const app = yield* loadAppConfigEffect(target.relayId, target.id)
  if (!app) {
    return yield* ResourceNotFoundError.make({
      message: "App not found",
      resource: "app",
    })
  }
  return app.config.sourceType === "compose"
    ? yield* refused(
        "Name the service this domain reaches: a Compose App runs several"
      )
    : APP_SERVICE
})

// The route answering there, refused as `findWebRoute` refuses.
const routeAt = <Route extends { hostname: string; path: string | null }>(
  routes: ReadonlyArray<Route>,
  at: WebRouteAt
) =>
  Effect.try({ try: () => findWebRoute(routes, at), catch: (cause) => cause })

// Adds a web route to a game server or an App, answered with how it stands.
const addRoute = Effect.fnUntraced(function* (
  caller: Caller,
  target: DomainTarget & { kind: "app" | "server" },
  input: AddDomainInput
) {
  const route = yield* webRoute(target, input)
  const resource = routesResource(target)
  const state = yield* runOperation(
    addWebRoute,
    { ...resource, route, ...(input.primary ? { primary: true } : {}) },
    caller
  )
  const saved = yield* routeAt(state.routes, route)
  return webDomain(
    saved,
    yield* namesOf(resource),
    target.kind === "app" && saved.id === primaryRouteId(state)
  )
})

const removeRoute = (
  caller: Caller,
  target: DomainTarget & { kind: "app" | "server" },
  at: WebRouteAt
) =>
  runOperation(removeWebRoute, { ...routesResource(target), at }, caller).pipe(
    Effect.asVoid
  )

// A game server's join address at a hostname: its row, if it has one.
const joinAt = (target: DomainTarget, hostname: string) =>
  listInstanceGameAddressesEffect(target.relayId, target.id).pipe(
    Effect.map((rows) => rows.find((row) => row.hostname === hostname))
  )

// The vanity domain a join address goes under, and its label there: the
// most specific of those the person may use, or the first when none is
// named, as the Network page's dialog chooses.
const joinName = Effect.fnUntraced(function* (
  caller: Caller,
  target: DomainTarget,
  hostname: string | undefined
) {
  const domains = (yield* joinVanityDomainsEffect(
    { instanceId: target.id, relayId: target.relayId },
    caller.user
  )).map(({ domain }) => domain)
  if (domains.length === 0) {
    return yield* StateConflictError.make({
      message: "There's no domain to put a join address under",
    })
  }
  if (hostname === undefined) {
    return { domain: domains[0]!, vanityLabel: undefined }
  }
  const domain = domains
    .filter((candidate) => hostname.endsWith(`.${candidate}`))
    .sort((left, right) => right.length - left.length)[0]
  if (!domain) {
    return yield* refused(`A join address goes under ${domains.join(", ")}`)
  }
  const vanityLabel = yield* parse(
    vanityLabelSchema,
    hostname.slice(0, -(domain.length + 1))
  )
  return { domain, vanityLabel }
})

const serverDomains: DomainKind = {
  list: (asker, target) =>
    Effect.gen(function* () {
      const resource = resourceOf(target)
      // Reading its routes checks the person may read its network first.
      const state = yield* promiseEffect(() =>
        getWebRoutesHandler(asker, resource)
      )
      const joins = yield* listInstanceGameAddressesEffect(
        target.relayId,
        target.id
      )
      const names = yield* namesOf(resource)
      return [
        ...joins.map(joinDomain),
        ...state.routes.map((route) => webDomain(route, names, false)),
      ]
    }),
  // With a port it's a web route; without, a join address to its game port.
  add: (caller, target, input) =>
    Effect.gen(function* () {
      const kind = { ...target, kind: "server" as const }
      if (input.port !== undefined) {
        return yield* addRoute(caller, kind, input)
      }
      if (input.service !== undefined || input.path !== undefined) {
        return yield* refused(
          "A join address goes straight to the game port; give a port for a web route"
        )
      }
      const { domain, vanityLabel } = yield* joinName(
        caller,
        target,
        input.hostname
      )
      const added = yield* runOperation(
        addInstanceDomain,
        {
          domain,
          instanceId: target.id,
          primary: input.primary ?? false,
          relayId: target.relayId,
          ...(vanityLabel === undefined ? {} : { vanityLabel }),
        },
        caller
      )
      const hostname = `${added.vanityLabel}.${added.domain}`
      const row = yield* joinAt(target, hostname)
      return row
        ? joinDomain(row)
        : {
            hostname,
            use: "join" as const,
            primary: input.primary ?? false,
            status: added.status,
            port: null,
            service: null,
            path: null,
            error: added.lastError,
          }
    }),
  // A join address by its hostname, else the web route there.
  remove: (caller, target, at) =>
    Effect.gen(function* () {
      const join =
        at.path === undefined ? yield* joinAt(target, at.hostname) : undefined
      if (join) {
        yield* runOperation(removeInstanceDomain, { id: join.id }, caller)
        return
      }
      yield* removeRoute(caller, { ...target, kind: "server" }, at)
    }),
  // As its Network page's star does, naming only the star: the address
  // keeps its name as it stands once the lane is held.
  primary: (caller, target, at) =>
    Effect.gen(function* () {
      const join =
        at.path === undefined ? yield* joinAt(target, at.hostname) : undefined
      if (!join) {
        return yield* refused(
          "A game server's primary address is one of its join addresses"
        )
      }
      yield* runOperation(
        renameInstanceDomain,
        { id: join.id, primary: true },
        caller
      )
      const rows = yield* listInstanceGameAddressesEffect(
        target.relayId,
        target.id
      )
      const row = rows.find((candidate) => candidate.id === join.id)
      return joinDomain(row ?? { ...join, primary: true })
    }),
}

const appDomains: DomainKind = {
  list: (asker, target) =>
    Effect.gen(function* () {
      const resource = resourceOf(target)
      // Reading its routes checks the person may read the App first.
      const state = yield* promiseEffect(() =>
        getWebRoutesHandler(asker, resource)
      )
      const rows = yield* listResourceWebHostnamesEffect(resource)
      const names = new Map(rows.map((row) => [row.hostname, row]))
      const primary = primaryRouteId(state)
      return [
        ...state.routes.map((route) =>
          webDomain(route, names, route.id === primary)
        ),
        ...rows
          .filter((row) => row.generated && !row.routed)
          .map(unroutedDomain),
      ]
    }),
  add: (caller, target, input) =>
    addRoute(caller, { ...target, kind: "app" }, input),
  // Its own generated address that nothing routes goes with its record;
  // anything else is the web route there.
  remove: (caller, target, at) =>
    Effect.gen(function* () {
      const unrouted =
        at.path === undefined
          ? (yield* listResourceWebHostnamesEffect(resourceOf(target))).find(
              (row) =>
                row.generated && !row.routed && row.hostname === at.hostname
            )
          : undefined
      if (unrouted) {
        yield* runOperation(releaseHostname, { id: unrouted.id }, caller)
        return
      }
      yield* removeRoute(caller, { ...target, kind: "app" }, at)
    }),
  primary: (caller, target, at) =>
    Effect.gen(function* () {
      const state = yield* runOperation(
        setPrimaryWebRoute,
        { appId: target.id, relayId: target.relayId, route: at },
        caller
      )
      return webDomain(
        yield* routeAt(state.routes, at),
        yield* namesOf(resourceOf(target)),
        true
      )
    }),
}

// A database's name is no web route: asked with a path or a service, the
// request means something else, and is refused rather than read as the
// name alone, whose last would close it.
const noRoute = refused(
  "A database's domain reaches its public port, with no service or path"
)

const databaseDomains: DomainKind = {
  list: (asker, target) =>
    Effect.gen(function* () {
      const resource = resourceOf(target)
      yield* promiseEffect(() =>
        requireResourcePermission(asker.person, resource, false)
      )
      const port = yield* databasePublicPortEffect(
        { databaseId: target.id, relayId: target.relayId },
        asker.subject
      )
      const rows = yield* listResourceWebHostnamesEffect(resource)
      return rows.map((row): InstanceDomain => ({
        hostname: row.hostname,
        use: "database",
        primary: false,
        status: nameStatus(row),
        port,
        service: null,
        path: null,
        error: row.lastError,
      }))
    }),
  // Its first opens it, at the port given; one left out is generated.
  add: (caller, target, input) =>
    Effect.gen(function* () {
      if (input.primary) {
        return yield* refused("A database has no primary address")
      }
      if (input.service !== undefined || input.path !== undefined) {
        return yield* noRoute
      }
      const added = yield* runOperation(
        addDatabaseName,
        {
          databaseId: target.id,
          relayId: target.relayId,
          ...(input.hostname === undefined ? {} : { hostname: input.hostname }),
          ...(input.port === undefined ? {} : { port: input.port }),
        },
        caller
      )
      const row = (yield* namesOf(resourceOf(target))).get(added.hostname)
      return {
        hostname: added.hostname,
        use: "database" as const,
        primary: false,
        status: row ? nameStatus(row) : null,
        port: added.port,
        service: null,
        path: null,
        error: row?.lastError ?? null,
      }
    }),
  // As deleting its row on the Domains table does; its last closes it.
  remove: (caller, target, at) =>
    Effect.gen(function* () {
      if (at.path !== undefined) return yield* noRoute
      const row = (yield* listResourceWebHostnamesEffect(
        resourceOf(target)
      )).find(
        (name) => name.status !== "removing" && name.hostname === at.hostname
      )
      if (!row) return yield* notFound(at.hostname, target)
      yield* runOperation(releaseHostname, { id: row.id }, caller)
    }),
  primary: () => refused("A database has no primary address"),
}

const kinds: { readonly [Kind in ResourceKind]: DomainKind } = {
  app: appDomains,
  database: databaseDomains,
  server: serverDomains,
}

// Whoever changes one of an instance's domains needs what every operation
// that may run for it needs, first, so nothing about its domains is read,
// or refused, for anyone else: whether a hostname is there or free isn't
// theirs to learn.
const mayChange = (caller: Caller, target: DomainTarget) =>
  promiseEffect(() =>
    requireResourcePermission(caller.user, resourceOf(target), true)
  )

/** An instance's domains, as far as the person may read its network. */
export const instanceDomains = (asker: Asker, target: DomainTarget) =>
  kinds[target.kind].list(asker, target)

/**
 * Gives an instance a domain: a game server a join address, or with a port
 * a web route; an App a web route; a database a public name.
 */
export const addInstanceDomainFor = (
  caller: Caller,
  target: DomainTarget,
  input: AddDomainInput
) =>
  mayChange(caller, target).pipe(
    Effect.andThen(parsedAdd(input)),
    Effect.flatMap((parsed) => kinds[target.kind].add(caller, target, parsed))
  )

/**
 * Takes one of an instance's domains away, found by its hostname, and by
 * its path where several web routes answer on it.
 */
export const removeInstanceDomainFor = (
  caller: Caller,
  target: DomainTarget,
  at: WebRouteAt
) =>
  mayChange(caller, target).pipe(
    Effect.andThen(parsedAt(at)),
    Effect.flatMap((parsed) =>
      kinds[target.kind].remove(caller, target, parsed)
    )
  )

/** Makes one of an instance's domains its primary address. */
export const primaryInstanceDomainFor = (
  caller: Caller,
  target: DomainTarget,
  at: WebRouteAt
) =>
  mayChange(caller, target).pipe(
    Effect.andThen(parsedAt(at)),
    Effect.flatMap((parsed) =>
      kinds[target.kind].primary(caller, target, parsed)
    )
  )

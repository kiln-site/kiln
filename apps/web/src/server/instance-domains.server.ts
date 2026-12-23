import {
  instanceNouns,
  type CliDomain,
  NO_ROUTE_PATH,
  primaryWebRoute,
  relaySubject,
  relayInstanceWebRouteInputSchema,
  scopeType,
  type RelayInstanceWebRoute,
  type ResourceKind,
  type WebRouteWww,
  webRouteHostnames,
} from "@workspace/contracts"
import { Effect } from "effect"
import type { z } from "zod"

import {
  keptRecordProxied,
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
import { promiseEffect } from "@/effect/promise"
import type { AppServices } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { dnsKey } from "@/lib/dns-operations"
import { vanityLabelSchema } from "@/lib/domain-schemas"
import { exclusive } from "@/operations/lanes"
import {
  operation,
  runOperation,
  signedIn,
  type Asker,
  type OperationCaller,
} from "@/operations/operation"
import {
  addInstanceDomain,
  joinVanityDomainsEffect,
  publishWebHostnameChange,
  removeInstanceDomain,
  renameInstanceDomain,
  syncManagedAddressesEffect,
} from "@/server/addresses.server"
import {
  addDatabaseName,
  databasePublicPortEffect,
  updateDatabaseName,
} from "@/server/database-public.server"
import type { WebHostnameCertificate } from "@/server/domains"
import { pendingWebCertificate } from "@/server/web-certificates.server"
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
  updateWebRoute,
  type WebRouteAt,
  type WebRouteChange,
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
   * a database's public name, or an App's own generated address that no
   * web route answers on yet ("Not routed" on its Network page).
   */
  readonly use: "join" | "web" | "database" | "unrouted"
  /** Its instance's primary address (★); a database has none. */
  readonly primary: boolean
  /**
   * How its DNS stands; null where Hearth has no DNS record for its name,
   * as for one under no domain connected to Kiln.
   */
  readonly status: string | null
  /** The port a web route reaches; null for a redirect. */
  readonly targetPort: number | null
  /** The port a database's public names are reached at. */
  readonly port: number | null
  /** The service an App's web route reaches; null for a redirect. */
  readonly service: string | null
  /** The path a web route answers on; null for every path. */
  readonly path: string | null
  /** Why its DNS last failed, as its row on the Network page says. */
  readonly error: string | null
  /**
   * What its certificate still waits for, as its row on the Network page
   * says; null once it has one, or where its Relay's Traefik doesn't serve it.
   */
  readonly certificate: WebHostnameCertificate | null
  /**
   * Whether its record goes through Cloudflare's proxy, as its row on the
   * Network page says; null where Kiln keeps no record of its own for it.
   */
  readonly proxied: boolean | null
  /** A web route's options, as the route dialog shows them; null else. */
  readonly route: WebRouteOptions | null
}

/** A domain as the CLI answers it, a web route's options among its own. */
export const cliDomain = (domain: InstanceDomain): CliDomain => ({
  hostname: domain.hostname,
  use: domain.use,
  primary: domain.primary,
  status: domain.status,
  targetPort: domain.targetPort,
  port: domain.port,
  service: domain.service,
  path: domain.path,
  error: domain.error,
  certificate: domain.certificate,
  proxied: domain.proxied,
  name: domain.route?.name ?? null,
  www: domain.route?.www ?? null,
  httpsRedirect: domain.route?.httpsRedirect ?? null,
  compress: domain.route?.compress ?? null,
  stripPrefix: domain.route?.stripPrefix ?? null,
  redirect: domain.route?.redirect
    ? {
        to: domain.route.redirect.to,
        permanent: domain.route.redirect.permanent,
        preservePath: domain.route.redirect.preservePath,
      }
    : null,
})

/** What a web route takes beside where it answers and what it reaches. */
export interface WebRouteOptions {
  /** Its label, empty when it has none. */
  readonly name: string
  readonly www: WebRouteWww
  readonly httpsRedirect: boolean
  readonly compress: boolean
  readonly stripPrefix: boolean
  readonly redirect: {
    readonly to: string
    readonly permanent: boolean
    readonly preservePath: boolean
  } | null
}

/** An instance with domains: a game server, an App or a database. */
export interface DomainTarget {
  readonly id: string
  readonly kind: ResourceKind
  readonly relayId: string
}

/** What adding a domain asks; each kind takes what fits it. */
export interface AddDomainInput {
  readonly deferCertificate?: boolean | undefined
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
  /** A web route's label. */
  readonly name?: string | undefined
  readonly www?: WebRouteWww | undefined
  readonly httpsRedirect?: boolean | undefined
  readonly compress?: boolean | undefined
  readonly stripPrefix?: boolean | undefined
  /** Makes a web route a redirect there, with no port. */
  readonly redirect?:
    | {
        readonly to: string
        readonly permanent?: boolean | undefined
        readonly preservePath?: boolean | undefined
      }
    | undefined
  /** Puts a web route's names through Cloudflare's proxy, or not. */
  readonly proxied?: boolean | undefined
}

/**
 * A change to one of an instance's domains: what it names changes, and
 * the rest stays. A web route takes all of it; another kind's domain only
 * what its Network page changes there.
 */
export interface DomainChange {
  /** A web route's target port, or a database's public port. */
  readonly port?: number | undefined
  readonly service?: string | undefined
  readonly name?: string | undefined
  readonly www?: WebRouteWww | undefined
  readonly httpsRedirect?: boolean | undefined
  readonly compress?: boolean | undefined
  readonly stripPrefix?: boolean | undefined
  /** Merged into its redirect; null makes it serve a port again. */
  readonly redirect?:
    | {
        readonly to?: string | undefined
        readonly permanent?: boolean | undefined
        readonly preservePath?: boolean | undefined
      }
    | null
    | undefined
  readonly proxied?: boolean | undefined
}

/** One domain to change, and the change. */
export interface DomainUpdate extends WebRouteAt {
  readonly change: DomainChange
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
  readonly update: Verb<DomainUpdate, InstanceDomain>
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

// Whether a name Kiln holds goes through Cloudflare's proxy, as its row on
// the Network page says.
const proxiedOf = (row: Address | undefined) =>
  row ? keptRecordProxied(row) : null

const joinDomain = (row: Address): InstanceDomain => ({
  hostname: row.hostname,
  use: "join",
  primary: row.primary,
  status: row.status,
  targetPort: null,
  port: null,
  service: null,
  path: null,
  error: row.lastError,
  certificate: null,
  proxied: proxiedOf(row),
  route: null,
})

const webDomain = (
  route: RelayInstanceWebRoute,
  names: ReadonlyMap<string, Address>,
  primary: boolean
): InstanceDomain => {
  const row = names.get(route.hostname)
  return {
    hostname: route.hostname,
    use: "web",
    primary,
    status: row ? nameStatus(row) : null,
    targetPort: route.targetPort,
    port: null,
    // A redirect reaches no service, whatever its Relay kept from before.
    service: route.redirect ? null : (route.service ?? null),
    path: route.path,
    error: row?.lastError ?? null,
    certificate: null,
    proxied: proxiedOf(row),
    route: {
      name: route.name,
      www: route.www,
      httpsRedirect: route.httpsRedirect,
      compress: route.compress,
      stripPrefix: route.stripPrefix,
      redirect: route.redirect && {
        to: route.redirect.to,
        permanent: route.redirect.permanent,
        preservePath: route.redirect.preservePath,
      },
    },
  }
}

// Whether a route answers on a name, its `www` name included: how the
// Network page tells an App's own generated address that nothing routes.
const served = (route: RelayInstanceWebRoute, hostname: string) =>
  webRouteHostnames(route).includes(hostname)

// A name an App holds that nothing routes yet, as its own generated
// address is until a route points it somewhere.
const unroutedDomain = (row: Address): InstanceDomain => ({
  hostname: row.hostname,
  use: "unrouted",
  primary: false,
  status: nameStatus(row),
  targetPort: null,
  port: null,
  service: null,
  path: null,
  error: row.lastError,
  certificate: null,
  proxied: proxiedOf(row),
  route: null,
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

// A web route as the Add Route dialog makes one, to a port or a redirect:
// what it isn't given is what the route's schema gives a new one, and
// what else a route needs is `webRoutes.add`'s to say.
const webRoute = Effect.fnUntraced(function* (input: AddDomainInput) {
  if (input.hostname === undefined) {
    return yield* refused("Name the domain a web route answers on")
  }
  return yield* parse(relayInstanceWebRouteInputSchema, {
    hostname: input.hostname,
    httpsRedirect: input.httpsRedirect,
    compress: input.compress,
    name: input.name,
    path: input.path ?? null,
    redirect: input.redirect,
    service: input.service,
    stripPrefix: input.stripPrefix,
    targetPort: input.port ?? null,
    www: input.www,
  })
})

const routeOnlyFields = [
  "deferCertificate",
  "service",
  "path",
  "name",
  "www",
  "httpsRedirect",
  "compress",
  "stripPrefix",
  "redirect",
] as const

// What a request gives that only a web route has, by name.
const routeOnly = (input: {
  readonly [Field in (typeof routeOnlyFields)[number]]?: unknown
}) => routeOnlyFields.filter((field) => input[field] !== undefined)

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
  const route = yield* webRoute(input)
  const resource = routesResource(target)
  const state = yield* runOperation(
    addWebRoute,
    {
      ...resource,
      route,
      ...(input.deferCertificate ? { deferCertificate: true } : {}),
      ...(input.primary ? { primary: true } : {}),
      ...(input.proxied === undefined ? {} : { proxied: input.proxied }),
    },
    caller
  )
  const saved = yield* routeAt(state.routes, route)
  return webDomain(
    saved,
    yield* namesOf(resource),
    target.kind === "app" && saved.id === primaryRouteId(state)
  )
})

// Changes one web route of a game server or an App, answered with how it
// stands after.
const updateRoute = Effect.fnUntraced(function* (
  caller: Caller,
  target: DomainTarget & { kind: "app" | "server" },
  { change, ...at }: DomainUpdate
) {
  const { port, ...rest } = change
  const routeChange: WebRouteChange = {
    ...rest,
    ...(port === undefined ? {} : { targetPort: port }),
  }
  const resource = routesResource(target)
  const state = yield* runOperation(
    updateWebRoute,
    { ...resource, change: routeChange, route: at },
    caller
  )
  const saved = yield* routeAt(state.routes, at)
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
  runOperation(
    removeWebRoute,
    { ...routesResource(target), route: at },
    caller
  ).pipe(Effect.asVoid)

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

// A database's name is no web route: asked with a path or a service, the
// request means something else, and is refused rather than read as the
// name alone, whose last would close it.
const noRoute = (fields: ReadonlyArray<string>) =>
  refused(
    `A database's domain reaches its public port, with no ${listed(fields)}`
  )

// A database's names point straight at its Relay, as a game server's join
// addresses at its game port: Cloudflare's proxy carries web traffic only.
const databaseUnproxied = refused(
  "A database's domain points straight at its Relay, never through Cloudflare's proxy"
)

const joinUnproxied = refused(
  "A join address points straight at its game server, never through Cloudflare's proxy"
)

const listed = (fields: ReadonlyArray<string>) =>
  fields.length <= 1
    ? (fields[0] ?? "")
    : `${fields.slice(0, -1).join(", ")} or ${fields.at(-1)}`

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
  // With a port or a redirect it's a web route; without, a join address
  // to its game port.
  add: (caller, target, input) =>
    Effect.gen(function* () {
      const kind = { ...target, kind: "server" as const }
      if (input.port !== undefined || input.redirect !== undefined) {
        return yield* addRoute(caller, kind, input)
      }
      const options = routeOnly(input)
      if (options.length > 0) {
        return yield* refused(
          `A join address goes straight to the game port, with no ${listed(options)}; give a port for a web route`
        )
      }
      if (input.proxied !== undefined) return yield* joinUnproxied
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
            targetPort: null,
            port: null,
            service: null,
            path: null,
            error: added.lastError,
            certificate: null,
            proxied: null,
            route: null,
          }
    }),
  // A join address is renamed or starred, which `update` doesn't do; else
  // the web route there.
  update: (caller, target, update) =>
    Effect.gen(function* () {
      const join =
        update.path === undefined
          ? yield* joinAt(target, update.hostname)
          : undefined
      if (join) {
        return yield* refused(
          "A join address goes straight to the game port, never through Cloudflare's proxy: only its name and which is primary change"
        )
      }
      return yield* updateRoute(caller, { ...target, kind: "server" }, update)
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
          .filter(
            (row) =>
              row.generated &&
              row.status !== "removing" &&
              !state.routes.some((route) => served(route, row.hostname))
          )
          .map(unroutedDomain),
      ]
    }),
  add: (caller, target, input) =>
    addRoute(caller, { ...target, kind: "app" }, input),
  update: (caller, target, update) =>
    updateRoute(caller, { ...target, kind: "app" }, update),
  // Its own generated address that no route serves, found as listing
  // finds it, goes with its record; anything else is the web route there.
  // Asking the routes first means a route whose name's row hasn't caught
  // up is removed rather than its name released from under it.
  remove: (caller, target, at) =>
    Effect.gen(function* () {
      const resource = resourceOf(target)
      const unrouted =
        at.path === undefined
          ? (yield* listResourceWebHostnamesEffect(resource)).find(
              (row) =>
                row.generated &&
                row.status !== "removing" &&
                row.hostname === at.hostname
            )
          : undefined
      if (unrouted) {
        const state = yield* promiseEffect(() =>
          getWebRoutesHandler(
            { person: caller.user, subject: relaySubject(caller) },
            resource
          )
        )
        if (!state.routes.some((route) => served(route, at.hostname))) {
          yield* runOperation(releaseHostname, { id: unrouted.id }, caller)
          return
        }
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

// One of a database's names as a change left it.
const databaseDomain = Effect.fnUntraced(function* (
  target: DomainTarget,
  name: { hostname: string; port: number | null }
) {
  const row = (yield* namesOf(resourceOf(target))).get(name.hostname)
  return {
    hostname: name.hostname,
    use: "database" as const,
    primary: false,
    status: row ? nameStatus(row) : null,
    targetPort: null,
    port: name.port,
    service: null,
    path: null,
    error: row?.lastError ?? null,
    certificate: null,
    proxied: proxiedOf(row),
    route: null,
  } satisfies InstanceDomain
})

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
        targetPort: null,
        port,
        service: null,
        path: null,
        error: row.lastError,
        certificate: null,
        proxied: proxiedOf(row),
        route: null,
      }))
    }),
  // Its first opens it, at the port given; one left out is generated.
  add: (caller, target, input) =>
    Effect.gen(function* () {
      if (input.primary) {
        return yield* refused("A database has no primary address")
      }
      const options = routeOnly(input)
      if (options.length > 0) return yield* noRoute(options)
      if (input.proxied !== undefined) return yield* databaseUnproxied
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
      return yield* databaseDomain(target, added)
    }),
  // As editing its row on the Domains table does, by the same operation:
  // the port all its names are reached at. A request here names no new
  // hostname, so it renames none.
  update: (caller, target, { change, hostname, path }) =>
    Effect.gen(function* () {
      if (path !== undefined) return yield* noRoute(["path"])
      const options = routeOnly(change)
      if (options.length > 0) return yield* noRoute(options)
      if (change.proxied !== undefined) return yield* databaseUnproxied
      if (change.port === undefined) {
        return yield* refused("A database's domain changes only its port")
      }
      const saved = yield* runOperation(
        updateDatabaseName,
        {
          change: { port: change.port },
          databaseId: target.id,
          hostname,
          relayId: target.relayId,
        },
        caller
      )
      return yield* databaseDomain(target, saved)
    }),
  // As deleting its row on the Domains table does; its last closes it.
  remove: (caller, target, at) =>
    Effect.gen(function* () {
      if (at.path !== undefined) return yield* noRoute(["path"])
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

/** Retry this instance's managed records without changing its routes. */
export const syncInstanceDomains = operation<DomainTarget>()({
  name: "domains.sync",
  doing: "Syncing its DNS records",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) => mayChange({ user: person }, input))
    ),
  locks: ({ input }) => [exclusive(dnsKey(resourceOf(input)))],
  run: ({ input }) => syncManagedAddressesEffect(resourceOf(input)),
  audit: ({ input }) => ({
    id: input.id,
    kind: scopeType(input.kind),
    relayId: input.relayId,
  }),
  publish: ({ input }) => publishWebHostnameChange([input.relayId]),
})

/** An instance's domains, as far as the person may read its network. */
// A web route's or a public name's certificate, from its Relay's snapshot.
const certified =
  (target: DomainTarget) =>
  (domain: InstanceDomain): InstanceDomain =>
    domain.use === "web" || domain.use === "database"
      ? {
          ...domain,
          certificate: pendingWebCertificate(
            resourceOf(target),
            domain.hostname
          ),
        }
      : domain

export const instanceDomains = (asker: Asker, target: DomainTarget) =>
  kinds[target.kind]
    .list(asker, target)
    .pipe(Effect.map((domains) => domains.map(certified(target))))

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
    Effect.flatMap((parsed) => kinds[target.kind].add(caller, target, parsed)),
    Effect.map(certified(target))
  )

/**
 * Changes one of an instance's domains, found by its hostname, and by its
 * path where several web routes answer on it. A change that names nothing
 * is refused before anything is read.
 */
export const updateInstanceDomainFor = (
  caller: Caller,
  target: DomainTarget,
  update: DomainUpdate
) =>
  Object.values(update.change).every((value) => value === undefined)
    ? refused("Name something of the domain to change")
    : mayChange(caller, target).pipe(
        Effect.andThen(parsedAt(update)),
        Effect.flatMap((at) =>
          kinds[target.kind].update(caller, target, {
            ...at,
            change: update.change,
          })
        ),
        Effect.map(certified(target))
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
    ),
    Effect.map(certified(target))
  )

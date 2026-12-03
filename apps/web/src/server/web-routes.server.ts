import {
  APP_SERVICE,
  NO_ROUTE_PATH,
  relayInstanceWebRouteInputSchema,
  relayInstanceWebRouteStateSchema,
  relayWebRouteInputsSchemaFor,
  webRouteHostnames,
  webRouteService,
  type AppBrickWeb,
  type RelayInstanceWebRouteInput,
  type WebRouteWww,
} from "@workspace/contracts"
import { Effect } from "effect"

import { promiseEffect, recoverPromise } from "@/effect/promise"
import { loadTunnelNameEffect, tunnelNameOf } from "@/effect/tunnel-names"
import { runAppEffect } from "@/effect/runtime"
import {
  keptRecordProxied,
  listResourceWebHostnamesEffect,
  type WebHostnameResource,
} from "@/effect/addresses"
import {
  loadPrimaryAddressEffect,
  setPrimaryAddressEffect,
} from "@/effect/primary-addresses"
import {
  InvalidRequestError,
  KilnFileError,
  ResourceNotFoundError,
} from "@/effect/errors"
import { appRunsComposeEffect } from "@/effect/app-deployments"
import {
  loadAppConfigEffect,
  loadAppKilnFileEffect,
} from "@/effect/managed-apps"
import { requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { dnsKey } from "@/lib/dns-operations"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { relayRpc } from "@/lib/relay-connection"
import { activeRelay, type PersistedRelay } from "@/lib/relay-registry"
import { exclusive } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  signedIn,
  type Asker,
  type PersonCaller,
} from "@/operations/operation"
import {
  requireResourcePermission,
  saveClaimingWebRouteHostnames,
  syncWebRouteHostnames,
} from "@/server/web-hostname-access.server"
import {
  generateAppHostnameEffect,
  publishWebHostnameChange,
  type WebHostnameProxyChange,
} from "@/server/addresses.server"

// An instance's web routes: read and saved one way, whatever kind it is.
// Its Relay keeps them and says whether its proxy serves them yet; Hearth
// keeps who holds each hostname, and its DNS record.

/** What saves a game server's routes, or an App's. */
export type SaveWebRoutesInput = WebHostnameResource & {
  /**
   * Saved for the Kiln file an App follows, which says which routes are
   * its own. Anyone else's save leaves those as they are. Never taken from
   * a request.
   */
  byKilnFile?: true
  /** The dialog's one switch, or each of a Kiln file's routes' own. */
  proxy?: WebHostnameProxyChange | ReadonlyArray<WebHostnameProxyChange>
  /**
   * Names whose proxy was asked for by name, as adding one route with it
   * is: refused where Kiln keeps no record of its own for one. A whole
   * save says the switch of every name of a route, its www name too, and
   * is taken where Kiln can. Never taken from a request.
   */
  proxyAsked?: ReadonlyArray<string>
  routes: ReadonlyArray<RelayInstanceWebRouteInput>
}

/**
 * The web route an instance's primary address names, if it is one, or its
 * tunnel name, whole. Whether that route still serves is for whoever reads
 * the routes with it to say (`primaryWebRoute`); a tunnel name taken away
 * is no one's.
 */
async function primaryOf(resource: WebHostnameResource) {
  const primary = await runAppEffect(
    "primaryAddresses.load",
    loadPrimaryAddressEffect({
      id: resource.resourceId,
      type: resource.resourceType,
    })
  )
  const name =
    primary?.kind === "tunnel"
      ? await runAppEffect(
          "tunnelNames.load",
          loadTunnelNameEffect(primary.ref)
        )
      : null
  return {
    primaryRouteId: primary?.kind === "route" ? primary.ref : null,
    primaryTunnelName: name ? tunnelNameOf(name) : null,
  }
}

/** An instance's web routes, with the address its primary names. */
async function withPrimaryRoute<State>(
  resource: WebHostnameResource,
  state: State
) {
  return { ...state, ...(await primaryOf(resource)) }
}

// Its Relay's name for it: the ID, and the kind as the Relay calls it.
const relayInstance = (resource: WebHostnameResource) => ({
  id: resource.resourceId,
  kind: resource.resourceType,
})

// An instance's web routes as its Relay keeps them, asked as whoever asks.
async function routesOn(
  relay: PersistedRelay,
  resource: WebHostnameResource,
  subject: string | undefined
) {
  return relayInstanceWebRouteStateSchema.parse(
    await relayRpc(
      relay,
      "instance.network.routes.read",
      relayInstance(resource),
      30_000,
      subject
    )
  )
}

/** An instance's web routes, and whether its Relay's proxy serves them. */
export async function getWebRoutesHandler(
  asker: Asker,
  resource: WebHostnameResource
) {
  await requireResourcePermission(asker.person, resource, false)
  const relay = await activeRelay(resource.relayId)
  return withPrimaryRoute(
    resource,
    await routesOn(relay, resource, asker.subject)
  )
}

/** Where a web route answers, which finds it among its instance's. */
export interface WebRouteAt {
  hostname: string
  /**
   * Its path, null for none. Left out, it names the hostname's only route,
   * and is refused where several answer on it.
   */
  path?: string | null | undefined
}

/**
 * The route answering at a hostname and path, named as its endpoint is
 * (`webRouteEndpoints`): `/` is a path of its own, not the same as none.
 * A hostname several answer on needs its path, so leaving it out never
 * picks one of them.
 */
export function findWebRoute<
  Route extends { hostname: string; path: string | null },
>(routes: ReadonlyArray<Route>, at: WebRouteAt): Route {
  const { hostname } = at
  const there = routes.filter((route) => route.hostname === hostname)
  if (at.path === undefined && there.length > 1) {
    throw InvalidRequestError.make({
      message: `Several web routes answer on ${hostname}. Name one by its path: ${there
        .map((other) => other.path ?? NO_ROUTE_PATH)
        .join(", ")}`,
    })
  }
  const route =
    at.path === undefined
      ? there[0]
      : there.find((other) => other.path === at.path)
  if (route) return route
  throw ResourceNotFoundError.make({
    message: `No web route answers on ${hostname}${at.path ?? ""}`,
    resource: "web route",
  })
}

// Who may change an instance's web routes, what a change holds, and what
// the audit records, for every way they're changed.
const changingRoutes = {
  doing: "Changing its web routes",
  authorize: ({
    input,
    user,
  }: {
    input: WebHostnameResource
    user: AuthenticatedUser | null
  }) =>
    signedIn(user).pipe(
      Effect.tap((person) =>
        promiseEffect(() => requireResourcePermission(person, input, true))
      )
    ),
  locks: ({ input }: { input: WebHostnameResource }) => [
    exclusive(dnsKey(input)),
  ],
  audit: ({ input }: { input: WebHostnameResource }) => ({
    id: input.resourceId,
    kind: input.resourceType,
    relayId: input.relayId,
  }),
}

/**
 * Saves an instance's web routes. Holds its DNS, so its hostnames are
 * claimed, saved on its Relay and given their records as one change.
 */
export const saveWebRoutes = operation<SaveWebRoutesInput>()({
  ...changingRoutes,
  name: "webRoutes.save",
  run: ({ context: user, input, subject }) =>
    promiseEffect(() => saveWebRoutesHandler(user, input, subject)),
})

/** A game server's or an App's, whose web routes change one at a time. */
type WebRoutesResource = WebHostnameResource & {
  resourceType: "app" | "instance"
}

/**
 * Its routes with one changed, as its kind saves them: each of an App's
 * names the service it reaches, a game server's none. A list its kind
 * can't take is refused, saying why.
 */
function changedRoutes(
  resource: WebRoutesResource,
  routes: ReadonlyArray<RelayInstanceWebRouteInput>
) {
  const parsed = relayWebRouteInputsSchemaFor(resource.resourceType).safeParse(
    resource.resourceType === "app"
      ? routes.map((route) => ({ ...route, service: webRouteService(route) }))
      : routes.map(({ service: _service, ...route }) => route)
  )
  if (!parsed.success) {
    throw InvalidRequestError.make({
      message: parsed.error.issues[0]?.message ?? "That route can't be saved",
    })
  }
  return parsed.data
}

/**
 * Adds one web route to an instance's. Its others are read once its DNS is
 * held, so a change made meanwhile is kept, and saved as the whole list is.
 */
export const addWebRoute = operation<
  WebRoutesResource & {
    /** Makes it its App's primary address, as its star does. */
    primary?: boolean
    /**
     * Puts its names through Cloudflare's proxy, or not, as the dialog's
     * switch does; left out, they stay as they are.
     */
    proxied?: boolean
    route: RelayInstanceWebRouteInput
  }
>()({
  ...changingRoutes,
  name: "webRoutes.add",
  run: ({
    context: user,
    input: { primary, proxied, route, ...resource },
    subject,
  }) =>
    promiseEffect(async () => {
      const app = { appId: resource.resourceId, relayId: resource.relayId }
      // Refused before it's saved: a route that can't be the primary asked
      // for isn't added without it.
      if (primary) {
        if (resource.resourceType !== "app") {
          throw InvalidRequestError.make({
            message:
              "A game server's primary address is one of its join addresses",
          })
        }
        await runAppEffect(
          "kilnFile.primary.held",
          refusePrimaryHeldEffect(app)
        )
        refuseRedirectingPrimary(route)
      }
      const relay = await activeRelay(resource.relayId)
      const { routes } = await routesOn(relay, resource, subject)
      const state = await saveWebRoutesHandler(
        user,
        {
          ...resource,
          ...proxyOf(route, proxied),
          ...(proxied ? { proxyAsked: [route.hostname] } : {}),
          routes: changedRoutes(resource, [...routes, route]),
        },
        subject
      )
      return primary
        ? makePrimaryRoute(relay, app, findWebRoute(state.routes, route), state)
        : state
    }),
})

/**
 * Removes the one web route answering where it's asked, read once its DNS
 * is held, and saves the rest as the whole list is.
 */
export const removeWebRoute = operation<
  WebRoutesResource & { at: WebRouteAt }
>()({
  ...changingRoutes,
  name: "webRoutes.remove",
  run: ({ context: user, input: { at, ...resource }, subject }) =>
    promiseEffect(async () => {
      const relay = await activeRelay(resource.relayId)
      const { routes } = await routesOn(relay, resource, subject)
      const gone = findWebRoute(routes, at)
      return saveWebRoutesHandler(
        user,
        {
          ...resource,
          routes: changedRoutes(
            resource,
            routes.filter((route) => route.id !== gone.id)
          ),
        },
        subject
      )
    }),
})

// The dialog's switch for a route's names, its www name too, when asked.
const proxyOf = (
  route: RelayInstanceWebRouteInput,
  proxied: boolean | undefined
) =>
  proxied === undefined
    ? {}
    : { proxy: { hostnames: webRouteHostnames(route), proxied } }

/**
 * A change to one web route, as the route dialog's edit makes it: what it
 * names changes, and the rest stays as the route is saved.
 */
export interface WebRouteChange {
  targetPort?: number | undefined
  service?: string | undefined
  name?: string | undefined
  www?: WebRouteWww | undefined
  httpsRedirect?: boolean | undefined
  stripPrefix?: boolean | undefined
  /**
   * Merged into the redirect it has, so one it hasn't needs `to`, and it
   * then has no port. Null makes it serve a port again.
   */
  redirect?:
    | {
        to?: string | undefined
        permanent?: boolean | undefined
        preservePath?: boolean | undefined
      }
    | null
    | undefined
  /** Puts its names through Cloudflare's proxy, or takes them out. */
  proxied?: boolean | undefined
}

// The route as the change leaves it, checked when it's saved with the rest.
function changedRoute(
  route: RelayInstanceWebRouteInput,
  change: WebRouteChange
): RelayInstanceWebRouteInput {
  const { proxied: _proxied, redirect: asked, targetPort, ...options } = change
  const redirect =
    asked === undefined
      ? route.redirect
      : asked === null
        ? null
        : { ...route.redirect, ...definedOf(asked) }
  if (redirect && redirect.to === undefined) {
    throw InvalidRequestError.make({
      message: "Give the URL it redirects to",
    })
  }
  const parsed = relayInstanceWebRouteInputSchema.safeParse({
    ...route,
    ...definedOf(options),
    redirect,
    // A redirect sends its visitors elsewhere, so it serves no port.
    targetPort: targetPort ?? (asked ? null : route.targetPort),
  })
  if (!parsed.success) {
    throw InvalidRequestError.make({
      message: parsed.error.issues[0]?.message ?? "That route can't be saved",
    })
  }
  return parsed.data
}

const definedOf = <A extends object>(value: A) =>
  Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined)
  ) as { [K in keyof A]?: Exclude<A[K], undefined> }

/**
 * The service an App's web route reaches when none is named: the one
 * anything but Compose runs. A Compose App's are its own to name, since
 * Kiln's name for that one service is none of theirs, and a route to it
 * would save and reach nothing.
 */
export async function appRouteService(app: {
  appId: string
  relayId: string
}): Promise<string> {
  const saved = await runAppEffect(
    "apps.config.load",
    loadAppConfigEffect(app.relayId, app.appId)
  )
  if (!saved) {
    throw ResourceNotFoundError.make({
      message: "App not found",
      resource: "app",
    })
  }
  const compose = await runAppEffect(
    "apps.runsCompose",
    appRunsComposeEffect(app.appId, saved.config)
  )
  if (compose) {
    throw InvalidRequestError.make({
      message:
        "Name the service this domain reaches: a Compose App runs several",
    })
  }
  return APP_SERVICE
}

/**
 * Changes the one web route answering where it's asked, read once its DNS
 * is held, so a change made meanwhile is kept, and saves it with the rest
 * as the whole list is. Its names' proxy switches only where Kiln keeps
 * their record, as the dialog's switch does for a route it edits.
 */
export const updateWebRoute = operation<
  WebRoutesResource & { at: WebRouteAt; change: WebRouteChange }
>()({
  ...changingRoutes,
  name: "webRoutes.update",
  run: ({ context: user, input: { at, change, ...resource }, subject }) =>
    promiseEffect(async () => {
      const relay = await activeRelay(resource.relayId)
      const { routes } = await routesOn(relay, resource, subject)
      const route = findWebRoute(routes, at)
      if (change.proxied !== undefined) {
        const names = await runAppEffect(
          "webHostnames.resource",
          listResourceWebHostnamesEffect(resource)
        )
        const row = names.find((name) => name.hostname === route.hostname)
        if (!row || keptRecordProxied(row) === null) {
          throw InvalidRequestError.make({
            message: `Kiln doesn't manage ${route.hostname}'s DNS record, so it has no Cloudflare proxy to switch`,
          })
        }
      }
      // A redirect made to serve a port again reaches a service. One it
      // was never given is its App's one service, which a Compose App has
      // none of: its is named.
      const serving =
        resource.resourceType === "app" &&
        route.redirect !== null &&
        change.redirect === null &&
        change.service === undefined &&
        webRouteService(route) === APP_SERVICE
          ? {
              ...change,
              service: await appRouteService({
                appId: resource.resourceId,
                relayId: resource.relayId,
              }),
            }
          : change
      const next = { ...changedRoute(route, serving), id: route.id }
      return saveWebRoutesHandler(
        user,
        {
          ...resource,
          ...proxyOf(next, change.proxied),
          routes: changedRoutes(
            resource,
            routes.map((other) => (other.id === route.id ? next : other))
          ),
        },
        subject
      )
    }),
})

async function saveWebRoutesHandler(
  user: AuthenticatedUser,
  {
    byKilnFile,
    proxy: asks,
    proxyAsked,
    routes: asked,
    ...resource
  }: SaveWebRoutesInput,
  subject: string | undefined
) {
  const relay = await activeRelay(resource.relayId)
  const proxy = [asks ?? []].flat()
  // Which routes are its Kiln file's is the file's to say, and those stay
  // as it set them. Only an App follows one.
  const routes = byKilnFile
    ? asked
    : resource.resourceType === "app"
      ? await import("@/server/kiln-file-routes.server").then(
          ({ withKilnRoutesEffect }) =>
            runAppEffect(
              "kilnFile.routes.byHand",
              withKilnRoutesEffect(
                user,
                { id: resource.resourceId, relayId: resource.relayId },
                asked,
                proxy
              )
            )
        )
      : asked.map(({ kilnFile: _mark, ...route }) => route)
  const state = await saveClaimingWebRouteHostnames(
    user,
    resource,
    routes.flatMap(webRouteHostnames),
    async () =>
      relayInstanceWebRouteStateSchema.parse(
        await relayRpc(
          relay,
          "instance.network.routes.write",
          { ...relayInstance(resource), routes },
          240_000,
          subject
        )
      ),
    proxy,
    proxyAsked
  )
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relay.id] },
    scope: { instanceId: resource.resourceId, relayId: relay.id },
    topics: ["instance-web-routes"],
    type: "hearth.invalidate",
  })
  // Kiln keeps the DNS records of hostnames in zones it manages.
  await syncWebRouteHostnames(resource)
  return withPrimaryRoute(resource, state)
}

/** Which of an App's web routes is its primary address. */
export interface SetPrimaryWebRouteInput {
  appId: string
  /**
   * Chosen by the Kiln file the App follows. Anyone else is refused while
   * the file names one. Never taken from a request.
   */
  byKilnFile?: true
  relayId: string
  /** The route, by its ID or where it answers, found among its current. */
  route: { id: string } | WebRouteAt
}

/**
 * Makes one of an App's web routes its primary address: the domain its
 * header and lists show. A game server's is one of its join addresses.
 */
export const setPrimaryWebRoute = operation<SetPrimaryWebRouteInput>()({
  name: "webRoutes.primary",
  doing: "Changing its primary domain",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) =>
        promiseEffect(() =>
          requireResourcePermission(person, appResource(input), true)
        )
      )
    ),
  locks: ({ input }) => [exclusive(dnsKey(appResource(input)))],
  run: ({ input, subject }) =>
    promiseEffect(() => setPrimaryWebRouteHandler(input, subject)),
  audit: ({ input }) => ({
    id: input.appId,
    kind: "app",
    relayId: input.relayId,
  }),
})

const appResource = (input: { appId: string; relayId: string }) =>
  ({
    relayId: input.relayId,
    resourceId: input.appId,
    resourceType: "app",
  }) as const

async function setPrimaryWebRouteHandler(
  input: SetPrimaryWebRouteInput,
  subject: string | undefined
) {
  const resource = appResource(input)
  if (!input.byKilnFile) {
    await runAppEffect("kilnFile.primary.held", refusePrimaryHeldEffect(input))
  }
  const relay = await activeRelay(resource.relayId)
  const state = await routesOn(relay, resource, subject)
  const chosen = input.route
  const route =
    "id" in chosen
      ? state.routes.find((candidate) => candidate.id === chosen.id)
      : findWebRoute(state.routes, chosen)
  if (!route) {
    throw ResourceNotFoundError.make({
      message: "That route is gone",
      resource: "web route",
    })
  }
  return makePrimaryRoute(relay, input, route, state)
}

function refuseRedirectingPrimary(route: { redirect?: unknown }) {
  if (route.redirect) {
    throw InvalidRequestError.make({
      message: "A route that redirects can't be the primary domain",
    })
  }
}

// Makes one of an App's routes, as its Relay has them, its primary
// address, answered with its routes.
async function makePrimaryRoute<State>(
  relay: PersistedRelay,
  app: { appId: string; relayId: string },
  route: { id: string; redirect?: unknown },
  state: State
) {
  refuseRedirectingPrimary(route)
  await runAppEffect(
    "primaryAddresses.set",
    setPrimaryAddressEffect(
      { id: app.appId, type: "app" },
      { kind: "route", ref: route.id }
    )
  )
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relay.id] },
    scope: { instanceId: app.appId, relayId: relay.id },
    topics: ["instance-web-routes"],
    type: "hearth.invalidate",
  })
  return withPrimaryRoute(appResource(app), state)
}

/**
 * Refuses a change by hand to the primary address of an App whose Kiln file
 * names one: the file would put it back when it next deploys.
 */
export const refusePrimaryHeldEffect = Effect.fn("KilnFile.primary.held")(
  function* (app: { appId: string; relayId: string }) {
    const file = yield* loadAppKilnFileEffect(app.relayId, app.appId)
    if (file?.primary) {
      return yield* new KilnFileError({
        message: `Its primary address is set by ${file.path} in its repository. Change it there, or stop following the file.`,
      })
    }
  }
)

/** A new App, and where its Brick says its website answers. */
export interface ServeNewAppInput {
  appId: string
  relayId: string
  web: AppBrickWeb
}

/**
 * Gives a new App its address under a vanity domain, and routes it to the
 * App's website: its first route, made with it. It is part of making the
 * App, so it takes what making one does, not changing a network, and
 * never names a hostname of anyone's choosing. Null when no vanity domain
 * applies: the App then has no address to route.
 */
export const serveNewApp = operation<ServeNewAppInput>()({
  name: "webRoutes.first",
  doing: "Giving this App its address",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) =>
        promiseEffect(() =>
          requireRelayPermission({
            permission: "app.create",
            relayId: input.relayId,
            user: person,
          })
        )
      )
    ),
  locks: ({ input }) => [exclusive(dnsKey(newApp(input)))],
  run: ({ context: user, input, subject }) =>
    promiseEffect(() => serveNewAppHandler(user, input, subject)),
  audit: ({ input }) => ({
    id: input.appId,
    kind: "app",
    relayId: input.relayId,
  }),
})

const newApp = (input: ServeNewAppInput) =>
  ({
    relayId: input.relayId,
    resourceId: input.appId,
    resourceType: "app",
  }) as const

async function serveNewAppHandler(
  user: AuthenticatedUser,
  input: ServeNewAppInput,
  subject: string | undefined
) {
  const resource = newApp(input)
  const hostname = await runAppEffect(
    "webHostnames.generate",
    generateAppHostnameEffect(resource)
  )
  if (hostname === null) return null
  publishWebHostnameChange([resource.relayId])
  await saveWebRoutesHandler(
    user,
    {
      ...resource,
      // Otherwise as a new route is, which the route's schema says.
      routes: [
        relayInstanceWebRouteInputSchema.parse({
          hostname,
          path: null,
          service: input.web.service ?? APP_SERVICE,
          targetPort: input.web.port,
        }),
      ],
    },
    subject
  )
  return hostname
}

/**
 * Gives a new App its address and routes it to its website. Never fails:
 * an App that couldn't be given one is still made, and says nothing of a
 * route it doesn't have.
 */
export async function serveNewAppBestEffort(
  caller: PersonCaller,
  input: ServeNewAppInput
): Promise<void> {
  await recoverPromise(
    () => runOperationPromise(serveNewApp, input, caller),
    (cause) =>
      console.warn(
        `[Kiln Domains] App ${input.appId} was created, but its address could not be routed to its website:`,
        cause
      )
  )
}

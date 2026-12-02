import {
  APP_SERVICE,
  relayInstanceWebRouteStateSchema,
  relayWebRouteInputsSchemaFor,
  webRouteHostnames,
  webRouteService,
  type AppBrickWeb,
  type RelayInstanceWebRouteInput,
} from "@workspace/contracts"
import { Effect } from "effect"

import { promiseEffect, recoverPromise } from "@/effect/promise"
import { loadTunnelNameEffect, tunnelNameOf } from "@/effect/tunnel-names"
import { runAppEffect } from "@/effect/runtime"
import type { WebHostnameResource } from "@/effect/addresses"
import {
  loadPrimaryAddressEffect,
  setPrimaryAddressEffect,
} from "@/effect/primary-addresses"
import { canonicalHostname } from "@/effect/hostname-claims"
import {
  InvalidRequestError,
  KilnFileError,
  ResourceNotFoundError,
} from "@/effect/errors"
import { loadAppKilnFileEffect } from "@/effect/managed-apps"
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
   * Its path, null for none. Left out, it names the hostname alone: its
   * only route, or else the one with no path, whose endpoint that is.
   */
  path?: string | null | undefined
}

/**
 * The route answering at a hostname and path, named as its endpoint is
 * (`webRouteEndpoints`): `/` is a path of its own, not the same as none.
 */
export function findWebRoute<
  Route extends { hostname: string; path: string | null },
>(routes: ReadonlyArray<Route>, at: WebRouteAt): Route {
  const hostname = canonicalHostname(at.hostname)
  const there = routes.filter((route) => route.hostname === hostname)
  const named =
    at.path !== undefined
      ? there.filter((route) => route.path === at.path)
      : there.length === 1
        ? there
        : there.filter((route) => route.path === null)
  const [route] = named
  if (route) return route
  if (at.path === undefined && there.length > 1) {
    throw InvalidRequestError.make({
      message: `Several web routes answer on ${hostname}. Name one by its path: ${there
        .map((other) => other.path)
        .join(", ")}`,
    })
  }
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
    route: RelayInstanceWebRouteInput
  }
>()({
  ...changingRoutes,
  name: "webRoutes.add",
  run: ({ context: user, input: { primary, route, ...resource }, subject }) =>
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
        { ...resource, routes: changedRoutes(resource, [...routes, route]) },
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

async function saveWebRoutesHandler(
  user: AuthenticatedUser,
  { byKilnFile, proxy: asks, routes: asked, ...resource }: SaveWebRoutesInput,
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
    proxy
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
      routes: [
        {
          hostname,
          httpsRedirect: true,
          name: "",
          path: null,
          redirect: null,
          service: input.web.service ?? APP_SERVICE,
          stripPrefix: true,
          targetPort: input.web.port,
          www: "none",
        },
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

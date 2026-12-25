import {
  APP_SERVICE,
  relayInstanceWebRouteStateSchema,
  relaySubject,
  relayWebRouteInputsSchemaFor,
  webRouteHostnames,
  type KilnRoute,
  type RelayInstanceWebRouteInput,
} from "@workspace/contracts"
import { Effect } from "effect"

import { listResourceAddressesEffect, type Address } from "@/effect/addresses"
import { KilnFileError } from "@/effect/errors"
import { loadAppKilnFileEffect } from "@/effect/managed-apps"
import { loadPrimaryAddressEffect } from "@/effect/primary-addresses"
import { promiseEffect } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { relayRpc } from "@/lib/relay-connection"
import { runOperationPromise, type PersonCaller } from "@/operations/operation"
import type { WebHostnameProxyChange } from "@/server/addresses.server"
import { requiredRelay } from "@/server/managed-database-access"

// The web routes a Kiln file sets. Each says so itself (`kilnFile`), kept
// with the route on its Relay, so which routes are the file's is never
// recorded anywhere else: a save that fails changes neither, and one made
// again comes to the same routes.
//
// The mark means something only while its App follows a file. Detaching
// changes no route: a mark left behind is taken off by whoever saves the
// App's routes next, and before the App follows a file again.

interface App {
  id: string
  relayId: string
}

// A route, as two of them are the same one: by where it answers.
const routeKey = (route: { hostname: string; path?: string | null }) =>
  `${route.hostname}${route.path ?? ""}`

// A route as it is saved, whichever of an App's it is and whoever's. A
// route the file set is the file's whole, as one made in the Add Route
// dialog is its maker's: a save by hand may change none of it.
const saved = (route: RelayInstanceWebRouteInput) =>
  JSON.stringify([
    route.hostname,
    route.path ?? null,
    route.name ?? "",
    route.httpsRedirect ?? true,
    route.compress ?? true,
    route.stripPrefix ?? true,
    route.redirect
      ? [
          route.redirect.to,
          route.redirect.permanent ?? true,
          route.redirect.preservePath ?? true,
        ]
      : null,
    route.service ?? APP_SERVICE,
    route.targetPort ?? null,
    route.www ?? "none",
  ])

const plain = ({ kilnFile: _mark, ...route }: RelayInstanceWebRouteInput) =>
  route

// What every span of an App's routes says of it.
const spanOf = (app: App) =>
  Effect.annotateCurrentSpan({
    "kiln.relay.id": app.relayId,
    "kiln.resource.id": app.id,
  })

// An App's web routes, as its Relay keeps them.
const routesOf = Effect.fn("KilnFile.routes.read")(function* (
  caller: PersonCaller,
  app: App
) {
  yield* spanOf(app)
  const state = yield* promiseEffect(async () =>
    relayRpc(
      await requiredRelay(app.relayId),
      "instance.network.routes.read",
      { id: app.id, kind: "app" },
      30_000,
      relaySubject(caller)
    )
  )
  return relayInstanceWebRouteStateSchema.parse(state).routes
})

// Saved whole, by the one operation that saves an instance's routes that
// way: with the hostname claims and DNS records a person's one route at a
// time is saved with.
const save = (
  caller: PersonCaller,
  app: App,
  routes: ReadonlyArray<RelayInstanceWebRouteInput>,
  proxy: ReadonlyArray<WebHostnameProxyChange> = []
) =>
  promiseEffect(async () => {
    const { saveWebRoutes } = await import("@/server/web-routes.server")
    return runOperationPromise(
      saveWebRoutes,
      {
        proxy,
        relayId: app.relayId,
        resourceId: app.id,
        resourceType: "app",
        routes,
      },
      { ...caller, initiator: "system" }
    )
  })

// The route as its Relay keeps it, without what Hearth keeps beside it.
const relayed = ({
  primary: _primary,
  proxied: _proxied,
  ...route
}: KilnRoute): RelayInstanceWebRouteInput => route

// The names Hearth holds for an App that its web routes may use.
const namesOf = (app: App) =>
  listResourceAddressesEffect({
    relayId: app.relayId,
    resourceId: app.id,
    resourceType: "app",
  }).pipe(
    Effect.map((rows) =>
      rows.filter((row) => !row.game && row.status !== "removing")
    )
  )

// Why a change by hand to something of a route the file set is refused.
const held = (what: string, file: { path: string }) =>
  new KilnFileError({
    message: `${what} is set by ${file.path} in its repository. Change it there, or stop following the file.`,
  })

/**
 * Saves the web routes an App's Kiln file says, beside the routes its
 * owner added themselves. Each is saved as the Add Route dialog would save
 * it. A route the file set before and no longer names is taken away.
 * Answers with what changed.
 */
export const saveKilnRoutesEffect = Effect.fn("KilnFile.routes.save")(
  function* (
    caller: PersonCaller,
    app: App,
    wanted: {
      /** The file's routes, as it says them. */
      routes: ReadonlyArray<KilnRoute>
      /**
       * Whether the App follows the file, so these routes are the file's
       * from now on. Initialized, they are its owner's like any other.
       */
      follows: boolean
    }
  ) {
    yield* spanOf(app)
    const current = yield* routesOf(caller, app)
    const at = (route: { hostname: string; path?: string | null }) =>
      current.find((other) => routeKey(other) === routeKey(route))
    const keys = new Set(wanted.routes.map((route) => routeKey(route)))
    const next: Array<RelayInstanceWebRouteInput> = [
      ...current.filter(
        (route) => !route.kilnFile && !keys.has(routeKey(route))
      ),
      ...wanted.routes.map((route) => {
        // One its owner had at the same address becomes the file's.
        const existing = at(route)
        return {
          ...plain(relayed(route)),
          ...(existing ? { id: existing.id } : {}),
          ...(wanted.follows ? { kilnFile: true as const } : {}),
        }
      }),
    ]
    // With its owner's routes they must be what one save may hold. Found
    // out here, before a name is claimed for any of them.
    const together = relayWebRouteInputsSchemaFor("app").safeParse(next)
    if (!together.success) {
      const issue = together.error.issues[0]
      const index = issue?.path[0]
      const where = typeof index === "number" ? next[index] : undefined
      if (issue?.code === "too_big" && where === undefined) {
        return yield* new KilnFileError({
          message: `Its Kiln file's routes and the ones set in Hearth are ${next.length} together, more than an App may have. Take some out of the file, or remove some in Hearth.`,
        })
      }
      // Which route, and why, name the addresses written in the file and
      // in Hearth: for whoever is shown it on a page.
      const unsavable =
        "Its Kiln file's routes can't be saved beside the ones set in Hearth"
      return yield* new KilnFileError({
        message: `${unsavable} (${where ? `${routeKey(where)}: ` : ""}${issue?.message ?? "they aren't valid together"})`,
        summary: unsavable,
      })
    }
    // A deployment that changes no route saves none: an App's deployments
    // then need nothing of its Relay's proxy or anyone's DNS. But a save cut
    // off before, once its Relay had the routes, leaves Hearth holding a
    // name no route uses, or a route's name without its record: saving what
    // its Relay serves again settles them.
    const unchanged =
      next.length === current.length &&
      next.every((route) => {
        const was = at(route)
        return (
          was !== undefined &&
          saved(was) === saved(route) &&
          (was.kilnFile === true) === (route.kilnFile === true)
        )
      })
    // Whether each of its names goes through Cloudflare, as the dialog's
    // switch says it: every name of a route, its www name too. Only a name
    // whose DNS Kiln manages has a record to switch.
    const proxied = new Map(
      wanted.routes.flatMap((route) =>
        webRouteHostnames(route).map((hostname) => [hostname, route.proxied])
      )
    )
    const names = yield* namesOf(app)
    const switched = names.filter(
      (row) =>
        row.connectionId !== null &&
        proxied.has(row.hostname) &&
        proxied.get(row.hostname) !== row.proxied
    )
    const settled =
      unchanged && switched.length === 0 && namesSettled(names, current)
    const state = settled
      ? null
      : yield* save(
          caller,
          app,
          next,
          [true, false]
            .map((through) => ({
              hostnames: [...proxied]
                .filter(([, asked]) => asked === through)
                .map(([hostname]) => hostname),
              proxied: through,
            }))
            .filter((change) => change.hostnames.length > 0)
        )
    const primary = yield* makePrimary(
      caller,
      app,
      wanted.routes.find((route) => route.primary),
      state?.routes ?? current
    )
    yield* Effect.annotateCurrentSpan("kiln.routes.saved", !settled)
    const theirs = current.filter((route) => route.kilnFile)
    const changes: Array<string> = [
      ...wanted.routes.flatMap((route) => {
        const was = at(route)
        return was === undefined
          ? [`Added ${routeKey(route)}`]
          : saved(was) === saved(route)
            ? []
            : [`Changed ${routeKey(route)}`]
      }),
      ...theirs
        .map((route) => routeKey(route))
        .filter((key) => !keys.has(key))
        .map((key) => `Removed ${key}`),
      ...switched.map((row) =>
        proxied.get(row.hostname)
          ? `${row.hostname} goes through Cloudflare's proxy now`
          : `${row.hostname} no longer goes through Cloudflare's proxy`
      ),
      ...primary,
    ]
    return changes
  }
)

// Makes the route the file says is its App's primary address that, as its
// star on the Network page does, unless it is already.
const makePrimary = Effect.fn("KilnFile.routes.primary")(function* (
  caller: PersonCaller,
  app: App,
  route: KilnRoute | undefined,
  routes: ReadonlyArray<{ hostname: string; id: string; path?: string | null }>
) {
  yield* spanOf(app)
  const chosen =
    route && routes.find((other) => routeKey(other) === routeKey(route))
  if (!route || !chosen) return []
  const primary = yield* loadPrimaryAddressEffect({ id: app.id, type: "app" })
  if (primary?.kind === "route" && primary.ref === chosen.id) return []
  yield* promiseEffect(async () => {
    const { setPrimaryWebRoute } = await import("@/server/web-routes.server")
    return runOperationPromise(
      setPrimaryWebRoute,
      {
        appId: app.id,
        byKilnFile: true,
        relayId: app.relayId,
        route: { id: chosen.id },
      },
      { ...caller, initiator: "system" }
    )
  })
  return [`${routeKey(route)} is its primary address now`]
})

// Whether the names Hearth holds for an App are those its routes use: each
// says a route uses it only when one does, and none is held that no route
// uses, but the address Kiln made it, which it keeps.
function namesSettled(
  rows: ReadonlyArray<Address>,
  routes: ReadonlyArray<RelayInstanceWebRouteInput>
) {
  const used = new Set(routes.flatMap(webRouteHostnames))
  const routed = new Set(
    rows.filter((row) => row.routed).map((row) => row.hostname)
  )
  return (
    [...used].every((hostname) => routed.has(hostname)) &&
    rows.every(
      (row) =>
        row.routed === used.has(row.hostname) &&
        (row.generated || used.has(row.hostname))
    )
  )
}

/**
 * Takes the mark off any route of an App that has it, before the App
 * follows a Kiln file: one left from a file it followed before is its
 * owner's route, and stays.
 */
export const releaseKilnRoutesEffect = Effect.fn("KilnFile.routes.release")(
  function* (caller: PersonCaller, app: App) {
    yield* spanOf(app)
    const current = yield* routesOf(caller, app)
    if (current.some((route) => route.kilnFile)) {
      yield* save(caller, app, current.map(plain))
    }
  }
)

/**
 * An App's web routes as someone saves them by hand, one route added,
 * changed or removed, each marked the file's that is. Refuses a save that
 * changes or takes away one its Kiln file set, or switches Cloudflare's
 * proxy for one's name: the file would put it back when it next deploys.
 */
export const withKilnRoutesEffect = Effect.fn("KilnFile.routes.byHand")(
  function* (
    user: AuthenticatedUser,
    app: App,
    routes: ReadonlyArray<RelayInstanceWebRouteInput>,
    proxy: ReadonlyArray<WebHostnameProxyChange> = []
  ) {
    yield* spanOf(app)
    // The mark is never taken from a request.
    const asked: Array<RelayInstanceWebRouteInput> = routes.map(plain)
    // Only the file it follows is read, never its configuration. One that
    // can't be read fails the save: whether it follows a file isn't known,
    // and a save that guessed it doesn't would take the file's routes for
    // its owner's.
    const file = yield* loadAppKilnFileEffect(app.relayId, app.id)
    // An App that follows no file has no route of one's.
    if (!file) return asked
    const theirs = (yield* routesOf({ user }, app)).filter(
      (route) => route.kilnFile
    )
    for (const route of theirs) {
      const next = asked.find((other) => routeKey(other) === routeKey(route))
      if (!next || saved(next) !== saved(route)) {
        return yield* held(routeKey(route), file)
      }
    }
    if (theirs.length > 0 && proxy.length > 0) {
      const named = new Set(theirs.flatMap(webRouteHostnames))
      const asks = new Map(
        proxy.flatMap((change) =>
          change.hostnames.map((hostname) => [
            hostname.toLowerCase(),
            change.proxied,
          ])
        )
      )
      const switched = (yield* namesOf(app)).find(
        (row) =>
          named.has(row.hostname) &&
          row.connectionId !== null &&
          asks.has(row.hostname) &&
          asks.get(row.hostname) !== row.proxied
      )
      if (switched) return yield* held(switched.hostname, file)
    }
    const names = new Set(theirs.map((route) => routeKey(route)))
    return asked.map((route) =>
      names.has(routeKey(route)) ? { ...route, kilnFile: true as const } : route
    )
  }
)

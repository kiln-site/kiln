import { assert, layer } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { addManualDomainEffect } from "@/effect/domains"
import {
  disposeAppRuntime,
  runAppEffect,
  type AppServices,
} from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { hearthLanes } from "@/operations/lanes"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertUser } from "@/test/seed"

import {
  addInstanceDomainFor,
  instanceDomains,
  removeInstanceDomainFor,
} from "./instance-domains.server"

// The Relay is the boundary: it keeps each instance's web routes and a
// database's public names as it is sent them, and answers reads from what
// it keeps. While a test holds them, its reads wait for the test to let
// them through.
const relay = vi.hoisted(() => ({
  routes: new Map<string, Array<Record<string, unknown>>>(),
  databasePublic: null as null | { hostnames: Array<string>; port: number },
  held: null as null | Array<() => void>,
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown>
  ) => {
    const held = relay.held
    if (
      held &&
      (operation === "instance.network.routes.read" ||
        operation === "database.list")
    ) {
      await new Promise<void>((resolve) => held.push(resolve))
    }
    const state = (routes: Array<Record<string, unknown>>) => ({
      edgeConnected: true,
      message: "Ready",
      proxyConnected: true,
      requiresRestart: false,
      routes,
      status: "ready",
    })
    switch (operation) {
      case "instance.network.routes.read":
        return state(relay.routes.get(String(payload.id)) ?? [])
      case "instance.network.routes.write": {
        const routes = (payload.routes as Array<Record<string, unknown>>).map(
          (route, index) => ({
            ...route,
            id: route.id ?? `f${String(index).padStart(7, "0")}`,
          })
        )
        relay.routes.set(String(payload.id), routes)
        return state(routes)
      }
      case "database.list":
        return [
          {
            database: {
              public: relay.databasePublic && {
                ...relay.databasePublic,
                certificateExpiresAt: null,
                error: null,
                state: "open",
              },
            },
          },
        ]
      case "database.public.write":
        relay.databasePublic = payload.public as typeof relay.databasePublic
        return { public: null }
    }
    throw new Error(`Relay is offline for ${operation}`)
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const serverId = "a".repeat(12)
const databaseId = "d".repeat(12)
const admin: AuthenticatedUser = {
  email: "admin@example.test",
  emailVerified: true,
  emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  id: "admin",
  isDevelopmentBypass: false,
  name: "admin",
  role: "admin",
  status: "enabled",
  twoFactorEnabled: false,
}
const caller = { user: admin }
const asker = { person: admin, subject: admin.id }
const server = { id: serverId, kind: "server", relayId } as const
const database = { id: databaseId, kind: "database", relayId } as const

const route = (hostname: string, path: string | null, id: string) => ({
  hostname,
  httpsRedirect: true,
  id,
  name: "",
  path,
  redirect: null,
  stripPrefix: true,
  targetPort: 8080,
  www: "none",
})

// Where each of the game server's routes answers, as its Relay keeps them.
const routed = () =>
  (relay.routes.get(serverId) ?? [])
    .map((saved) => `${String(saved.hostname)}${String(saved.path ?? "")}`)
    .sort()

// Run on Hearth's runtime, as a server function or the CLI API runs them.
const run = <A>(effect: Effect.Effect<A, unknown, AppServices>) =>
  Effect.tryPromise({
    try: () => runAppEffect("instanceDomains.test", effect),
    catch: (cause) => cause as { _tag: string; message: string },
  })

// Runs changes at once, provably together: the Relay holds their reads
// until every one is in flight, its read held or waiting on its lane, and
// then answers them all.
const together = <A>(
  changes: ReadonlyArray<Effect.Effect<A, unknown, AppServices>>
) =>
  Effect.gen(function* () {
    const held: Array<() => void> = []
    relay.held = held
    const running = yield* Effect.forkChild(
      Effect.all(changes.map(run), { concurrency: "unbounded" })
    )
    yield* Effect.sync(() => held.length + hearthLanes.pending.waiting).pipe(
      Effect.filterOrFail((inFlight) => inFlight >= changes.length),
      Effect.eventually
    )
    relay.held = null
    for (const release of held) release()
    return yield* Fiber.join(running)
  })

const refusal = <A>(effect: Effect.Effect<A, unknown, AppServices>) =>
  Effect.flip(run(effect)).pipe(
    Effect.map((error) => `${error._tag}: ${error.message}`)
  )

describeMysql("one of an instance's domains, added or removed", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keeps every web route but the one it changes, whoever saved them",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId)
          yield* insertUser("admin", { role: "admin" })
          // Saved by someone else, which this caller never read.
          relay.routes.set(serverId, [
            route("shop.example.test", null, "00000001"),
            route("api.example.test", null, "00000002"),
            route("api.example.test", "/v2", "00000003"),
          ])

          // Two at once each land, beside what was there.
          yield* together(
            ["blog.example.test", "docs.example.test"].map((hostname) =>
              addInstanceDomainFor(caller, server, { hostname, port: 8080 })
            )
          )
          assert.deepStrictEqual(routed(), [
            "api.example.test",
            "api.example.test/v2",
            "blog.example.test",
            "docs.example.test",
            "shop.example.test",
          ])

          // A hostname several routes answer on needs its path, even with
          // one that has none, and nothing changes until it's given.
          assert.match(
            yield* refusal(
              removeInstanceDomainFor(caller, server, {
                hostname: "api.example.test",
              })
            ),
            /^InvalidRequestError/u
          )
          assert.lengthOf(routed(), 5)
          yield* run(
            removeInstanceDomainFor(caller, server, {
              hostname: "api.example.test",
              path: "none",
            })
          )
          assert.deepStrictEqual(routed(), [
            "api.example.test/v2",
            "blog.example.test",
            "docs.example.test",
            "shop.example.test",
          ])
          // One it doesn't have removes nothing.
          assert.match(
            yield* refusal(
              removeInstanceDomainFor(caller, server, {
                hostname: "gone.example.test",
              })
            ),
            /^ResourceNotFoundError/u
          )
          assert.lengthOf(routed(), 4)
        })
    )

    it.effect("keeps a database's other names when it's given one", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRelay(relayId)
        yield* insertUser("admin", { role: "admin" })
        yield* addManualDomainEffect("data.example", null)
        relay.databasePublic = null

        // Two at once each land: the first opens it, the other joins it.
        yield* together(
          ["orders.data.example", "reports.data.example"].map((hostname) =>
            addInstanceDomainFor(caller, database, { hostname, port: 25_432 })
          )
        )
        assert.deepStrictEqual(relay.databasePublic, {
          hostnames: ["orders.data.example", "reports.data.example"],
          port: 25_432,
        })
        assert.deepStrictEqual(
          (yield* run(instanceDomains(asker, database))).map(
            ({ hostname, port }) => `${hostname}:${port}`
          ),
          ["orders.data.example:25432", "reports.data.example:25432"]
        )

        // Removing one leaves the other open.
        yield* run(
          removeInstanceDomainFor(caller, database, {
            hostname: "orders.data.example",
          })
        )
        assert.deepStrictEqual(relay.databasePublic, {
          hostnames: ["reports.data.example"],
          port: 25_432,
        })
      })
    )

    it.effect(
      "tells someone who may not change its domains nothing about them",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId)
          yield* insertUser("admin", { role: "admin" })
          yield* insertUser("viewer")
          yield* insertGrant({
            relayId,
            resourceId: databaseId,
            resourceType: "database",
            role: "viewer",
            userId: "viewer",
          })
          yield* addManualDomainEffect("data.example", null)
          relay.databasePublic = null
          yield* run(
            addInstanceDomainFor(caller, database, {
              hostname: "orders.data.example",
              port: 25_432,
            })
          )

          // One it has and one it hasn't are refused alike, and nothing
          // changes.
          const viewer = {
            user: { ...admin, id: "viewer", role: "user" as const },
          }
          const [held, missing] = yield* Effect.all(
            ["orders.data.example", "missing.data.example"].map((hostname) =>
              refusal(removeInstanceDomainFor(viewer, database, { hostname }))
            )
          )
          assert.match(held!, /^PermissionDeniedError/u)
          assert.strictEqual(missing, held)
          assert.deepStrictEqual(relay.databasePublic, {
            hostnames: ["orders.data.example"],
            port: 25_432,
          })
        })
    )
  })
})

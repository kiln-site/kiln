import { assert, layer } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { addManualDomainEffect } from "@/effect/domains"
import { createAppRecordEffect } from "@/effect/managed-apps"
import {
  disposeAppRuntime,
  runAppEffect,
  type AppServices,
} from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { hearthLanes } from "@/operations/lanes"
import { runOperation } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

import {
  addInstanceDomainFor,
  instanceDomains,
  removeInstanceDomainFor,
  updateInstanceDomainFor,
} from "./instance-domains.server"
import { setWebRoutesCompression, updateWebRoute } from "./web-routes.server"

// An App's config is kept encrypted with it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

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
      compresses: true,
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
const appId = "c".repeat(12)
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
const app = { id: appId, kind: "app", relayId } as const

const route = (hostname: string, path: string | null, id: string) => ({
  hostname,
  compress: true,
  httpsRedirect: true,
  id,
  name: "",
  path,
  redirect: null,
  stripPrefix: true,
  targetPort: 8080,
  www: "none",
})

// Each of an instance's routes as its Relay keeps them, by where it answers.
const saved = (id: string) =>
  Object.fromEntries(
    (relay.routes.get(id) ?? []).map(({ id: _id, ...rest }) => [
      `${String(rest.hostname)}${String(rest.path ?? "")}`,
      rest,
    ])
  )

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

// The names Hearth holds for anyone, by name.
const claimed = Effect.map(
  selectRows<{ hostname: string }>("hostname_claim"),
  (rows) => rows.map((row) => row.hostname).sort()
)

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

    it.effect(
      "changes one web route and keeps every other, whoever saved them",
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
          const before = saved(serverId)

          // Two at once each land, and each changes only what it names.
          yield* together([
            updateInstanceDomainFor(caller, server, {
              hostname: "shop.example.test",
              change: { name: "Shop", httpsRedirect: false },
            }),
            updateInstanceDomainFor(caller, server, {
              hostname: "api.example.test",
              path: "none",
              change: { port: 9090 },
            }),
          ])
          assert.deepStrictEqual(saved(serverId), {
            ...before,
            "shop.example.test": {
              ...before["shop.example.test"],
              name: "Shop",
              compress: true,
              httpsRedirect: false,
            },
            "api.example.test": {
              ...before["api.example.test"],
              targetPort: 9090,
            },
          })

          // A redirect takes its port away; taking the redirect away needs
          // one again, and nothing changes until it's given.
          yield* run(
            updateInstanceDomainFor(caller, server, {
              hostname: "api.example.test",
              path: "/v2",
              change: { redirect: { to: "https://shop.example.test" } },
            })
          )
          const redirecting = {
            ...before["api.example.test/v2"],
            redirect: {
              permanent: true,
              preservePath: true,
              to: "https://shop.example.test/",
            },
            targetPort: null,
          }
          assert.deepStrictEqual(
            saved(serverId)["api.example.test/v2"],
            redirecting
          )
          assert.match(
            yield* refusal(
              updateInstanceDomainFor(caller, server, {
                hostname: "api.example.test",
                path: "/v2",
                change: { redirect: null },
              })
            ),
            /^InvalidRequestError/u
          )
          assert.deepStrictEqual(
            saved(serverId)["api.example.test/v2"],
            redirecting
          )

          // A change that names nothing is refused, even with its Relay
          // away, since nothing is read for it.
          relay.held = []
          assert.match(
            yield* refusal(
              updateInstanceDomainFor(caller, server, {
                hostname: "shop.example.test",
                change: {},
              })
            ),
            /^InvalidRequestError/u
          )
          relay.held = null
        })
    )

    it.effect("leaves an App's Kiln file the routes it holds", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRelay(relayId)
        yield* insertUser("admin", { role: "admin" })
        yield* insertRows("app", {
          app_id: appId,
          relay_id: relayId,
          name: "Shop",
          config_ciphertext: "config",
          created_by: "admin",
          owner_id: "admin",
          kiln_file: JSON.stringify({ commit: "", path: "kiln.yaml" }),
          created_at: 0,
          updated_at: 0,
        })
        relay.routes.set(appId, [
          {
            ...route("file.example.test", null, "00000001"),
            kilnFile: true,
            service: "app",
          },
          { ...route("mine.example.test", null, "00000002"), service: "app" },
        ])
        const before = saved(appId)

        // The file's is refused, as the page's save refuses it.
        assert.match(
          yield* refusal(
            updateInstanceDomainFor(caller, app, {
              hostname: "file.example.test",
              change: { port: 9090 },
            })
          ),
          /^KilnFileError/u
        )
        assert.deepStrictEqual(saved(appId), before)

        // Its owner's changes, and the file's keeps its mark.
        yield* run(
          updateInstanceDomainFor(caller, app, {
            hostname: "mine.example.test",
            change: { www: "redirect" },
          })
        )
        assert.deepStrictEqual(saved(appId), {
          ...before,
          "mine.example.test": {
            ...before["mine.example.test"],
            www: "redirect",
          },
        })

        // Turning compression off for them all passes the file's over,
        // rather than being refused for it.
        yield* run(
          runOperation(
            setWebRoutesCompression,
            {
              compress: false,
              relayId,
              resourceId: appId,
              resourceType: "app",
            },
            caller
          )
        )
        assert.deepStrictEqual(saved(appId), {
          ...before,
          "mine.example.test": {
            ...before["mine.example.test"],
            compress: false,
            www: "redirect",
          },
        })
      })
    )

    it.effect(
      "has a Compose App's redirect name its service to serve a port again",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId)
          yield* insertUser("admin", { role: "admin" })
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            deploys: {
              sourceType: "compose",
              compose:
                "services:\n  frontend:\n    image: nginx\n  backend:\n    image: nginx\n",
            },
            name: "Shop",
            relayId,
          })
          relay.routes.set(appId, [])

          // A redirect reaches no service, so it's added without one.
          yield* run(
            addInstanceDomainFor(caller, app, {
              hostname: "old.example.test",
              redirect: { to: "https://new.example.test" },
            })
          )
          const before = saved(appId)

          // Serving a port again, it reaches one of the file's services:
          // the one Kiln calls an App's own is none of them, and a route
          // to it would save and reach nothing.
          assert.match(
            yield* refusal(
              updateInstanceDomainFor(caller, app, {
                hostname: "old.example.test",
                change: { port: 8080, redirect: null },
              })
            ),
            /^InvalidRequestError: Name the service/u
          )
          assert.deepStrictEqual(saved(appId), before)

          yield* run(
            updateInstanceDomainFor(caller, app, {
              hostname: "old.example.test",
              change: { port: 8080, redirect: null, service: "frontend" },
            })
          )
          const now = saved(appId)["old.example.test"]
          assert.strictEqual(now?.service, "frontend")
          assert.strictEqual(now?.targetPort, 8080)
          assert.strictEqual(now?.redirect, null)
        })
    )

    it.effect(
      "lists an App's redirect with no service, and its unrouted address as no route",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId)
          yield* insertUser("admin", { role: "admin" })
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            deploys: { sourceType: "image", image: "nginx" },
            name: "Shop",
            relayId,
          })
          // A route made a redirect keeps the service it reached before.
          relay.routes.set(appId, [
            { ...route("shop.example.test", null, "00000001"), service: "app" },
            {
              ...route("old.example.test", null, "00000002"),
              redirect: {
                permanent: true,
                preservePath: true,
                to: "https://shop.example.test",
              },
              service: "app",
              targetPort: null,
            },
            {
              ...route("busy-heron.apps.example", null, "00000003"),
              service: "app",
            },
          ])
          // Addresses Kiln made the App: one no route answers on yet, and
          // one a route serves though its row hasn't caught up, which the
          // Network page lists as the route alone.
          const generated = (id: string, hostname: string) =>
            insertRows("instance_address", {
              id,
              hostname,
              relay_id: relayId,
              resource_type: "app",
              resource_id: appId,
              integration_id: "cloudflare",
              is_generated: 1,
              routed: 0,
              status: "active",
              created_at: 0,
              updated_at: 0,
            })
          yield* generated(
            "00000000-0000-4000-8000-000000000001",
            "quiet-otter.apps.example"
          )
          yield* generated(
            "00000000-0000-4000-8000-000000000002",
            "busy-heron.apps.example"
          )

          const listed = yield* run(instanceDomains(asker, app))
          assert.strictEqual(listed.length, 4)
          const by = Object.fromEntries(
            listed.map(({ hostname, use, targetPort, port, service }) => [
              hostname,
              { port, service, targetPort, use },
            ])
          )
          assert.deepStrictEqual(by, {
            "shop.example.test": {
              port: null,
              service: "app",
              targetPort: 8080,
              use: "web",
            },
            "old.example.test": {
              port: null,
              service: null,
              targetPort: null,
              use: "web",
            },
            "busy-heron.apps.example": {
              port: null,
              service: "app",
              targetPort: 8080,
              use: "web",
            },
            "quiet-otter.apps.example": {
              port: null,
              service: null,
              targetPort: null,
              use: "unrouted",
            },
          })

          // Removing each goes as listing found it: the route, leaving the
          // App its address, and the address no route serves.
          yield* run(
            removeInstanceDomainFor(caller, app, {
              hostname: "busy-heron.apps.example",
            })
          )
          assert.notProperty(saved(appId), "busy-heron.apps.example")
          const held = () =>
            selectRows<{ hostname: string }>("instance_address").pipe(
              Effect.map((rows) => rows.map((row) => row.hostname).sort())
            )
          assert.deepStrictEqual(yield* held(), [
            "busy-heron.apps.example",
            "quiet-otter.apps.example",
          ])
          yield* run(
            removeInstanceDomainFor(caller, app, {
              hostname: "quiet-otter.apps.example",
            })
          )
          assert.deepStrictEqual(yield* held(), ["busy-heron.apps.example"])
        })
    )

    it.effect(
      "refuses Cloudflare's proxy for a name Kiln keeps no record of, saving nothing",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId)
          yield* insertUser("admin", { role: "admin" })
          yield* addManualDomainEffect("sites.example", null)
          relay.routes.set(serverId, [])

          // Asked when it's added, before its Relay is sent anything.
          assert.match(
            yield* refusal(
              addInstanceDomainFor(caller, server, {
                hostname: "shop.sites.example",
                port: 8080,
                proxied: true,
              })
            ),
            /^InvalidRequestError/u
          )
          assert.deepStrictEqual(routed(), [])

          // Or of a route it has, either way, as the page's switch is off.
          yield* run(
            addInstanceDomainFor(caller, server, {
              hostname: "shop.sites.example",
              port: 8080,
            })
          )
          const before = saved(serverId)
          for (const proxied of [true, false]) {
            assert.match(
              yield* refusal(
                updateInstanceDomainFor(caller, server, {
                  hostname: "shop.sites.example",
                  change: { proxied, port: 9090 },
                })
              ),
              /^InvalidRequestError/u
            )
          }
          assert.deepStrictEqual(saved(serverId), before)
          assert.deepStrictEqual(
            (yield* run(instanceDomains(asker, server))).map(
              ({ hostname, proxied }) => ({ hostname, proxied })
            ),
            [{ hostname: "shop.sites.example", proxied: null }]
          )

          // A Network page's edit asks for the switch only when it's
          // turned, by the route's ID: left alone, it saves, and such a
          // name stays as it is.
          const [kept] = relay.routes.get(serverId) ?? []
          const page = {
            relayId,
            resourceId: serverId,
            resourceType: "instance" as const,
            route: { id: String(kept?.id) },
          }
          yield* run(
            runOperation(
              updateWebRoute,
              { ...page, change: { name: "Shop", www: "serve" } },
              caller
            )
          )
          assert.deepInclude(saved(serverId)["shop.sites.example"], {
            name: "Shop",
            www: "serve",
          })
          assert.deepStrictEqual(
            (yield* run(instanceDomains(asker, server))).map(
              ({ hostname, proxied }) => ({ hostname, proxied })
            ),
            [{ hostname: "shop.sites.example", proxied: null }]
          )

          // Renamed to another such name with the switch turned on, it is
          // refused once the name is claimed: nothing is saved, and the
          // name is let go.
          const named = saved(serverId)
          assert.match(
            yield* refusal(
              runOperation(
                updateWebRoute,
                {
                  ...page,
                  change: { hostname: "store.sites.example", proxied: true },
                },
                caller
              )
            ),
            /^InvalidRequestError: Kiln doesn't manage store\.sites\.example/u
          )
          assert.deepStrictEqual(saved(serverId), named)
          assert.deepStrictEqual(yield* claimed, [
            "shop.sites.example",
            "www.shop.sites.example",
          ])

          // Renamed with the switch left alone, the new name is claimed
          // and the old let go by the same save.
          yield* run(
            runOperation(
              updateWebRoute,
              { ...page, change: { hostname: "store.sites.example" } },
              caller
            )
          )
          assert.deepStrictEqual(routed(), ["store.sites.example"])
          assert.strictEqual(
            saved(serverId)["store.sites.example"]?.name,
            "Shop"
          )
          assert.deepStrictEqual(yield* claimed, [
            "store.sites.example",
            "www.store.sites.example",
          ])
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
            ({ hostname, port, targetPort }) =>
              `${hostname}:${port}:${targetPort}`
          ),
          [
            "orders.data.example:25432:null",
            "reports.data.example:25432:null",
          ]
        )

        // Its port moves for every name, as editing one on its page does.
        yield* run(
          updateInstanceDomainFor(caller, database, {
            hostname: "orders.data.example",
            change: { port: 25_433 },
          })
        )
        assert.deepStrictEqual(relay.databasePublic, {
          hostnames: ["orders.data.example", "reports.data.example"],
          port: 25_433,
        })

        // Removing one leaves the other open.
        yield* run(
          removeInstanceDomainFor(caller, database, {
            hostname: "orders.data.example",
          })
        )
        assert.deepStrictEqual(relay.databasePublic, {
          hostnames: ["reports.data.example"],
          port: 25_433,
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
          const [held, missing, changed] = yield* Effect.all([
            ...["orders.data.example", "missing.data.example"].map((hostname) =>
              refusal(removeInstanceDomainFor(viewer, database, { hostname }))
            ),
            refusal(
              updateInstanceDomainFor(viewer, database, {
                hostname: "orders.data.example",
                change: { port: 25_433 },
              })
            ),
          ])
          assert.match(held!, /^PermissionDeniedError/u)
          assert.strictEqual(missing, held)
          assert.strictEqual(changed, held)
          assert.deepStrictEqual(relay.databasePublic, {
            hostnames: ["orders.data.example"],
            port: 25_432,
          })
        })
    )
  })
})

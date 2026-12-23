import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import { runOperationPromise } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

import { addWebRoute, setWebRoutesCompression } from "./web-routes.server"

const relayId = "1".repeat(12)
const serverId = "a".repeat(12)
const siblingId = "b".repeat(12)
const appId = "c".repeat(12)

// The Relay is the boundary: it reads the routes it's given, keeps none, and
// says whose it was sent.
const relay = vi.hoisted(() => ({
  routes: [] as Array<Record<string, unknown>>,
  saved: [] as Array<{ id: string; kind: string }>,
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { id: string; kind: string; routes?: ReadonlyArray<object> }
  ) => {
    const state = (routes: ReadonlyArray<object>) => ({
      compresses: true,
      edgeConnected: true,
      message: "Ready",
      proxyConnected: true,
      requiresRestart: false,
      routes: routes.map((route, index) => ({
        ...route,
        id: `0000000${index}`,
      })),
      status: "ready",
    })
    if (operation === "instance.network.routes.read") return state(relay.routes)
    if (operation !== "instance.network.routes.write")
      throw new Error(`Unexpected Relay request ${operation}`)
    relay.saved.push({ id: payload.id, kind: payload.kind })
    return state(payload.routes ?? [])
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

afterAll(() => disposeAppRuntime())

const at = Date.UTC(2026, 0, 1)
const member = (id: string): AuthenticatedUser => ({
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: new Date(at).toISOString(),
  id,
  isDevelopmentBypass: false,
  name: id,
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
})

const grant = (
  userId: string,
  resourceType: "instance" | "relay",
  resourceId: string,
  permissions: ReadonlyArray<AccessPermission>
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({ id, relayId, resourceId, resourceType, userId })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: id,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
  })

const route = {
  hostname: "site.example.test",
  compress: true,
  httpsRedirect: true,
  name: "",
  path: null,
  redirect: null,
  stripPrefix: true,
  targetPort: 8080,
  www: "none" as const,
}

// Whether someone's route reached the Relay, for a game server or an App.
const saves = (
  userId: string,
  of:
    | { resourceId: string; resourceType: "instance" }
    | { resourceId: string; resourceType: "app" }
) =>
  Effect.promise(() =>
    runOperationPromise(
      addWebRoute,
      of.resourceType === "app"
        ? { ...of, relayId, route: { ...route, service: "web" } }
        : { ...of, relayId, route },
      { user: member(userId) }
    ).then(
      () => true,
      () => false
    )
  )

describeMysql("Changing an instance's web routes", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "takes changing its network, whatever kind it is, and not configuring an App",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.saved.length = 0
          yield* insertRelay(relayId)
          for (const id of ["networker", "configurer", "neighbour"]) {
            yield* insertUser(id)
          }
          // On a Relay it reaches every game server and App there.
          yield* grant("networker", "relay", relayId, [
            "instance.network.write",
          ])
          // Configuring Apps no longer saves their routes.
          yield* grant("configurer", "relay", relayId, [
            "app.read",
            "app.manage",
          ])
          // On one game server it is that game server's alone.
          yield* grant("neighbour", "instance", siblingId, [
            "instance.network.write",
          ])
          const server = {
            resourceId: serverId,
            resourceType: "instance",
          } as const
          const app = { resourceId: appId, resourceType: "app" } as const

          assert.isTrue(yield* saves("networker", server))
          assert.isTrue(yield* saves("networker", app))
          assert.isFalse(yield* saves("configurer", app))
          assert.isFalse(yield* saves("configurer", server))
          assert.isFalse(yield* saves("neighbour", server))
          assert.isFalse(yield* saves("neighbour", app))
          assert.isTrue(
            yield* saves("neighbour", {
              resourceId: siblingId,
              resourceType: "instance",
            })
          )
          // Only what was allowed reached the Relay, as the kind it is.
          assert.deepStrictEqual(relay.saved, [
            { id: serverId, kind: "instance" },
            { id: appId, kind: "app" },
            { id: siblingId, kind: "instance" },
          ])
        })
    )

    it.effect(
      "turns compression off for every route that serves, and changes nothing else",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId)
          yield* insertUser("networker")
          yield* grant("networker", "relay", relayId, [
            "instance.network.write",
          ])
          const redirect = {
            ...route,
            hostname: "old.example.test",
            redirect: {
              permanent: true,
              preservePath: true,
              to: "https://site.example.test/",
            },
            targetPort: null,
          }
          relay.routes = [
            route,
            { ...route, compress: false, path: "/raw" },
            { ...route, name: "Map", path: "/map" },
            redirect,
          ]
          const { routes } = yield* Effect.promise(() =>
            runOperationPromise(
              setWebRoutesCompression,
              {
                compress: false,
                relayId,
                resourceId: serverId,
                resourceType: "instance",
              },
              { user: member("networker") }
            )
          )
          relay.routes = []
          assert.deepStrictEqual(
            routes.map(({ id: _id, ...saved }) => saved),
            [
              { ...route, compress: false },
              { ...route, compress: false, path: "/raw" },
              { ...route, compress: false, name: "Map", path: "/map" },
              redirect,
            ]
          )
        })
    )
  })
})

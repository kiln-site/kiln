import { assert, layer } from "@effect/vitest"
import { relayInstanceSchema, type RelayInstance } from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { databaseTableName } from "@/lib/database-config"
import { afterAll, afterEach, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime, runAppEffect } from "@/effect/runtime"
import {
  markAddressesRemovingEffect,
  type WebHostnameResource,
} from "@/effect/addresses"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { reconcileDueDnsEffect } from "@/lib/dns-worker.server"
import { betterAuthSecrets } from "@/lib/environment"
import { runOperationPromise } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertInstance,
  insertRelay,
  insertRows,
  selectRows,
} from "@/test/seed"

import { encryptWithKeyring } from "../../keyring.mjs"

import {
  createInstanceDomainHandler,
  getInstanceDomainHandler,
  moveInstanceDomainsEffect,
  moveResourceWebHostnamesEffect,
  removeInstanceDomainHandler,
  removeRelayAddressesEffect,
  resyncAddressesEffect,
} from "./addresses.server"
import { loadDomainConnectionCredentialEffect } from "@/effect/domains"
import {
  getDomainSettingsHandler,
  refreshCloudflareDomainsHandler,
  saveDomainConnectionHandler,
} from "./domain-settings.server"
import { syncInstanceDomains } from "./instance-domains.server"
import {
  generateAppHostnameBestEffort,
  getResourceWebHostnamesHandler,
  releaseWebHostnameHandler,
} from "./web-hostname-access.server"
import { updateInstancePort } from "./instance-verbs.server"
import {
  addWebRoute,
  removeWebRoute,
  updateWebRoute,
} from "./web-routes.server"

// How a game server's addresses, an App's address and the hostnames their
// web routes answer on behave together, as Cloudflare and the pages that
// read them see it. Two stores hold these names today and are to become
// one: nothing here says which store a name is in, so it should all still
// hold afterwards.

// A platform administrator: who may do what is other suites' to test.
const user = vi.hoisted((): AuthenticatedUser => ({
  email: "owner@example.test",
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  id: "owner",
  isDevelopmentBypass: false,
  name: "owner",
  role: "admin",
  status: "enabled",
  twoFactorEnabled: false,
}))
vi.mock("@/server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth")>()),
  requireEligibleResourceUser: async () => user,
}))
vi.mock("@/lib/access-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-control")>()),
  requireRelayPermission: async () => undefined,
}))

// The Relays are a boundary: each lists the game servers it runs, as its
// snapshot does, and keeps the routes it is sent. None is connected unless
// a test says so, so where a Relay is reached for the web is the address
// Hearth has for it. A connected one has pushed what it lists.
const relays = vi.hoisted(() => {
  const state = {
    connected: new Set<string>(),
    instances: {} as Record<string, Array<unknown>>,
    // Each instance's web routes, as it was last sent them.
    routes: {} as Record<string, Array<object>>,
    // Relays with no web proxy, which serve no websites.
    withoutProxy: new Set<string>(),
    snapshot: (relayId: string) => ({
      instances: state.instances[relayId] ?? [],
      node: {
        arch: "arm64",
        connectedAt: "2026-01-01T00:00:00.000Z",
        cpu: { cores: 4, loadPercent: 0 },
        docker: { available: true, version: "test" },
        id: relayId,
        memory: { totalBytes: 1, usedBytes: 0 },
        name: "Relay",
        platform: "linux",
        storage: { totalBytes: 1, usedBytes: 0 },
        version: "test",
      },
    }),
  }
  return state
})
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnectionSnapshot: (relayId: string) =>
    relays.connected.has(relayId)
      ? { ...relays.snapshot(relayId), relay: { publicHost: "203.0.113.25" } }
      : null,
  relayRpc: async (
    relay: { id: string },
    operation: string,
    payload: { id?: string; routes?: Array<object> }
  ) => {
    if (operation === "relay.snapshot") return relays.snapshot(relay.id)
    if (operation === "relay.certificates.release") {
      return {}
    }
    if (operation === "relay.proxy.read") {
      const mode = relays.withoutProxy.has(relay.id) ? "hearth" : "traefik"
      return {
        diagnostics: {
          browserOrigin: "https://relay.test",
          containerRunning: mode === "traefik",
          mode,
          ports: [80, 443].map((port) => ({
            available: true,
            owner: null,
            port,
          })),
          publicReachability: "unknown",
          status: mode === "traefik" ? "ready" : "hearth",
          warnings: [],
          webRoutes: mode === "traefik",
        },
      }
    }
    // A save of ports that asks for nothing new: its Relay already has
    // them, and says so.
    if (operation === "instance.network.ports.write") {
      return {
        changed: false,
        instance: (relays.instances[relay.id] ?? []).find(
          (instance) =>
            (instance as { id: string }).id ===
            (payload as { instanceId?: string }).instanceId
        ),
        recreated: false,
      }
    }
    const routesState = (routes: Array<object>) => ({
      compresses: true,
      edgeConnected: true,
      message: "Ready",
      proxyConnected: true,
      requiresRestart: false,
      routes,
      status: "ready",
    })
    if (operation === "instance.network.routes.read") {
      return routesState(relays.routes[String(payload.id)] ?? [])
    }
    if (operation === "instance.network.routes.write") {
      const routes = (payload.routes ?? []).map((route, index) => ({
        ...route,
        id: `0000000${index}`,
      }))
      relays.routes[String(payload.id)] = routes
      return routesState(routes)
    }
    throw new Error(`Unexpected Relay request ${operation}`)
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"s".repeat(32)}`)

const relayOne = "1".repeat(12)
const relayTwo = "2".repeat(12)
const serverId = "a".repeat(12)
const movedServerId = "c".repeat(12)
const appId = "d".repeat(12)
// Kiln's own vanity domain, the default, which anyone gets an address under.
const zone = { id: "f".repeat(32), name: "kiln.test" }
// Where Hearth reaches a Relay, which is where its web routes are served.
const webHost = (relayId: string) => `${relayId}.relay.test`

interface FakeRecord {
  comment?: string
  content?: string
  data?: { port: number; target: string }
  name: string
  proxied?: boolean
  type: string
}

// Cloudflare is the other boundary: one zone, a set of DNS records by ID,
// which can refuse to delete the records under some names for a while.
function fakeCloudflare() {
  let zones = [zone]
  const records = new Map<string, FakeRecord>()
  const refusesDeleting = new Set<string>()
  let nextId = 0
  const success = (result: unknown) =>
    Response.json({ errors: [], result, success: true })
  const failure = (status: number, code?: number) =>
    Response.json(
      {
        errors: [{ code, message: "Cloudflare is unavailable" }],
        success: false,
      },
      { status }
    )
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      const recordId = url.pathname.split("/")[6] ?? ""
      if (url.pathname.endsWith("/zones")) {
        return success(zones.map((item) => ({ ...item, status: "active" })))
      }
      if (url.pathname.split("/")[4] !== zones[0]?.id) return failure(403)
      if (method === "GET") {
        const name = url.searchParams.get("name")
        return success(
          [...records]
            .filter(([, record]) => record.name === name)
            .map(([id, record]) => ({
              ...record,
              comment: record.comment ?? null,
              id,
            }))
        )
      }
      const create = (body: FakeRecord) => {
        nextId += 1
        const id = `record-${nextId}`
        records.set(id, body)
        return { id, name: body.name, type: body.type }
      }
      if (method === "POST" && recordId === "batch") {
        const batch = JSON.parse(String(init?.body)) as {
          deletes: Array<{ id: string }>
          posts: Array<FakeRecord>
        }
        if (batch.deletes.some(({ id }) => !records.has(id))) {
          return failure(404, 81_044)
        }
        for (const { id } of batch.deletes) records.delete(id)
        return success({ posts: batch.posts.map(create) })
      }
      if (method === "POST") {
        return success(create(JSON.parse(String(init?.body)) as FakeRecord))
      }
      const found = records.get(recordId)
      // Gone, as one deleted in Cloudflare's dashboard is.
      if (!found) return failure(404, 81_044)
      if (method === "DELETE") {
        if (refusesDeleting.has(found.name)) return failure(503)
        records.delete(recordId)
        return success({ id: recordId })
      }
      const body = JSON.parse(String(init?.body)) as FakeRecord
      records.set(recordId, body)
      return success({ id: recordId, name: body.name, type: body.type })
    })
  )
  return {
    // A new account has its own IDs even for records copied there.
    transfer: (destinations: typeof zones, copy: boolean | "unmarked") => {
      zones = destinations
      const old = [...records]
      records.clear()
      if (copy) {
        for (const [id, record] of old) {
          if (copy === "unmarked") delete record.comment
          records.set(`new-${id}`, record)
        }
      }
    },
    edited: (name: string, changes: Partial<FakeRecord>) => {
      for (const record of records.values()) {
        if (record.name === name) Object.assign(record, changes)
      }
    },
    external: (name: string, content: string) =>
      records.set(name, { name, content, type: "A" }),
    /** Every record: `TYPE name content`, or an SRV's port and target. */
    records: () =>
      [...records.values()]
        .map((record) =>
          record.type === "SRV"
            ? `SRV ${record.name} ${record.data?.port} ${record.data?.target}`
            : `${record.type} ${record.name} ${record.content}${record.proxied ? " (proxied)" : ""}`
        )
        .sort(),
    refusesDeleting,
  }
}

// A game server as its Relay reports it: one players join by name, unless
// it says otherwise.
const gameServer = (id: string, change: Partial<RelayInstance> = {}) =>
  relayInstanceSchema.parse({
    brickPrimaryPortProtocol: "tcp",
    brickType: "minecraft",
    connectAddress: "203.0.113.10:25565",
    containerId: "container",
    desiredState: "running",
    directory: id,
    game: "Minecraft",
    id,
    implementation: "Paper",
    javaVersion: "21",
    name: id,
    observedState: "running",
    publicHost: "203.0.113.10",
    publicPort: 25_565,
    service: id,
    status: "running",
    version: "1.21.11",
    ...change,
  })

const server = {
  relayId: relayOne,
  resourceId: serverId,
  resourceType: "instance",
} as const
const app = {
  relayId: relayOne,
  resourceId: appId,
  resourceType: "app",
} as const

const seed = Effect.gen(function* () {
  yield* resetDatabase
  relays.instances = {}
  relays.routes = {}
  relays.connected.clear()
  relays.withoutProxy.clear()
  yield* insertRelay(relayOne)
  yield* insertRelay(relayTwo)
  yield* insertRows("domain_integration", {
    id: "cloudflare",
    provider: "cloudflare",
    owner_id: null,
    name: "Cloudflare",
    api_token_ciphertext: encryptWithKeyring(
      "api-token",
      betterAuthSecrets(),
      "kiln-cloudflare-api-token"
    ),
    blacklist_patterns: "[]",
    zones: JSON.stringify([zone]),
    last_verified_at: Date.now(),
    created_at: 0,
    updated_at: 0,
  })
  yield* insertRows("domain", {
    domain: zone.name,
    integration_id: "cloudflare",
    zone_id: zone.id,
    zone_name: zone.name,
    is_default: true,
    enabled: true,
    created_at: 0,
    updated_at: 0,
  })
})

// A game server on a Relay, which its Relay lists from then on.
const runs = (relayId: string, instance: RelayInstance) =>
  Effect.gen(function* () {
    yield* insertInstance(relayId, instance.id, { owner_id: user.id })
    relays.instances[relayId] = [...(relays.instances[relayId] ?? []), instance]
  })

const hasApp = insertRows("app", {
  app_id: appId,
  relay_id: relayOne,
  name: "Shop",
  config_ciphertext: "config",
  created_by: user.id,
  owner_id: user.id,
  created_at: 0,
  updated_at: 0,
})

// Giving a game server an address by a name someone chose, as its Network
// page does.
const addAddress = (relayId: string, instanceId: string, name: string) =>
  Effect.promise(() =>
    createInstanceDomainHandler({
      domain: zone.name,
      instanceId,
      primary: true,
      relayId,
      vanityLabel: name,
    })
  )

// The address a game server's Network page shows for it.
const addressOf = (relayId: string, instanceId: string) =>
  Effect.promise(() => getInstanceDomainHandler({ instanceId, relayId })).pipe(
    Effect.map(({ assignment }) => assignment)
  )

// The ID the Domains page knows one of a game server's addresses by.
const addressId = (name: string) =>
  Effect.promise(() => getDomainSettingsHandler()).pipe(
    Effect.map(
      (settings) =>
        settings.managedDomains.find((domain) => domain.vanityLabel === name)
          ?.id ?? ""
    )
  )

const route = {
  compress: true,
  httpsRedirect: true,
  name: "",
  path: null,
  redirect: null,
  stripPrefix: true,
  targetPort: 8080,
  www: "none" as const,
}

// Adds an instance a web route on each hostname, and removes one, as its
// Network page does: a rejected change says why.
const changed = (run: () => Promise<unknown>) =>
  Effect.promise(() =>
    run().then(
      () => null,
      (error: unknown) =>
        error instanceof Error ? error.message : String(error)
    )
  )

const routesOf = (resource: WebHostnameResource) => ({
  relayId: resource.relayId,
  resourceId: resource.resourceId,
  resourceType:
    resource.resourceType === "app" ? ("app" as const) : ("instance" as const),
})

const addRoutes = (
  resource: WebHostnameResource,
  hostnames: ReadonlyArray<string>
) =>
  changed(async () => {
    for (const hostname of hostnames) {
      await runOperationPromise(
        addWebRoute,
        {
          ...routesOf(resource),
          route: {
            ...route,
            hostname,
            ...(resource.resourceType === "app" ? { service: "web" } : {}),
          },
        },
        { user }
      )
    }
  })

const removeRoute = (resource: WebHostnameResource, hostname: string) =>
  changed(() =>
    runOperationPromise(
      removeWebRoute,
      { ...routesOf(resource), route: { hostname } },
      { user }
    )
  )

// The hostnames an instance's Network page lists for its routes.
const routeHostnames = (resource: WebHostnameResource) =>
  Effect.promise(() => getResourceWebHostnamesHandler(resource)).pipe(
    Effect.map(({ hostnames }) => hostnames)
  )

// And how each stands, by name.
const routeStatuses = (resource: WebHostnameResource) =>
  routeHostnames(resource).pipe(
    Effect.map((hostnames) =>
      Object.fromEntries(
        hostnames.map(({ hostname, lastError, status }) => [
          hostname,
          lastError ? `${status}: ${lastError}` : status,
        ])
      )
    )
  )

// Who holds each name Kiln keeps.
const claims = Effect.map(
  selectRows<{
    hostname: string
    relay_id: string
    resource_id: string
    resource_type: string
  }>("hostname_claim"),
  (rows) =>
    Object.fromEntries(
      rows.map((row) => [
        row.hostname,
        `${row.resource_type} ${row.resource_id} on ${row.relay_id.trim()}`,
      ])
    )
)

// One pass of the DNS worker, which finishes what requests leave undone.
const dnsWorkerPass = Effect.promise(() =>
  runAppEffect("Domains.dns.pass", reconcileDueDnsEffect)
)

const refused = <A>(run: () => Promise<A>) =>
  Effect.promise(() =>
    run().then(
      () => null,
      (error: unknown) =>
        error instanceof Error ? error.message : String(error)
    )
  )

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(() => disposeAppRuntime())

describeMysql("a game server's address and its web routes", () => {
  layer(TestDatabase)((it) => {
    // A game server with an address, and a web route on that same name.
    const routedAddress = Effect.gen(function* () {
      yield* seed
      const cloudflare = fakeCloudflare()
      yield* runs(relayOne, gameServer(serverId))
      yield* addAddress(relayOne, serverId, "arena")
      assert.isNull(yield* addRoutes(server, ["arena.kiln.test"]))
      return cloudflare
    })

    it.effect(
      "refreshes a legacy zone cache with the account of each zone",
      () =>
        Effect.gen(function* () {
          yield* seed
          const cloudflare = fakeCloudflare()
          const settings = Effect.promise(() => getDomainSettingsHandler())
          assert.deepEqual((yield* settings).connections[0]?.zones, [zone])

          const first = {
            ...zone,
            account: { id: "a".repeat(32), name: "Studio" },
          }
          const second = {
            id: "b".repeat(32),
            name: "other.test",
            account: { id: "c".repeat(32) },
          }
          cloudflare.transfer([first, second], false)
          yield* Effect.promise(() => refreshCloudflareDomainsHandler())
          assert.deepEqual((yield* settings).connections[0]?.zones, [
            first,
            second,
          ])

          const renamed = {
            ...first,
            account: { ...first.account, name: "Workshop" },
          }
          cloudflare.transfer([renamed, second], false)
          yield* Effect.promise(() => refreshCloudflareDomainsHandler())
          assert.deepEqual((yield* settings).connections[0]?.zones, [
            renamed,
            second,
          ])
        })
    )

    it.effect(
      "keeps failed connections cached and only reports failures the caller can manage",
      () =>
        Effect.gen(function* () {
          yield* seed
          const cached = {
            id: "d".repeat(32),
            name: "previous.test",
            account: { id: "e".repeat(32), name: "Previous" },
          }
          yield* insertRows(
            "domain_integration",
            [user.id, "another-user"].map((owner) => ({
              id: owner,
              provider: "cloudflare",
              owner_id: owner,
              name: owner,
              api_token_ciphertext: "unreadable",
              blacklist_patterns: "[]",
              zones: JSON.stringify([cached]),
              created_at: 0,
              updated_at: 0,
            }))
          )
          const active = {
            ...zone,
            account: { id: "f".repeat(32), name: "Active" },
          }
          fakeCloudflare().transfer([active], false)
          const failed = yield* Effect.promise(() =>
            refreshCloudflareDomainsHandler()
          )
          assert.deepEqual(failed, [user.id])
          const { connections } = yield* Effect.promise(() =>
            getDomainSettingsHandler()
          )
          assert.deepEqual(
            connections.flatMap((connection) => connection.zones),
            [active, cached]
          )
        })
    )

    const destination = { ...zone, id: "b".repeat(32) }
    const reconnect = (zoneId: string, reconnectZoneIds: string[] = []) =>
      saveDomainConnectionHandler({
        id: "cloudflare",
        apiToken: "replacement-cloudflare-token",
        reconnectZoneIds,
        platform: true,
        name: "Cloudflare",
        domains: [{ domain: zone.name, zoneId }],
        defaultDomain: zone.name,
      })

    it.effect(
      "keeps the same names and updates copied records under the new zone ID",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* routedAddress
          assert.isNull(yield* addRoutes(server, ["site.kiln.test"]))
          const before = cloudflare.records()
          const held = yield* claims
          const primary = yield* addressOf(relayOne, serverId)
          cloudflare.transfer([destination], true)
          // Save can arrive before the dialog's discovery has finished.
          yield* Effect.promise(() => reconnect(zone.id))
          yield* dnsWorkerPass
          const saved =
            yield* loadDomainConnectionCredentialEffect("cloudflare")
          assert.deepInclude(saved.domains[0], {
            isDefault: true,
            zoneId: destination.id,
          })
          assert.equal(saved.apiToken, "replacement-cloudflare-token")
          assert.deepEqual(yield* claims, held)
          assert.equal(
            (yield* addressOf(relayOne, serverId))?.address,
            primary?.address
          )
          assert.deepEqual(yield* routeStatuses(server), {
            "arena.kiln.test": "active",
            "site.kiln.test": "active",
          })
          assert.deepEqual(cloudflare.records(), before)
          const id = yield* addressId("arena")
          yield* Effect.promise(() => removeInstanceDomainHandler({ id }))
          yield* dnsWorkerPass
          assert.deepEqual(cloudflare.records(), [
            `CNAME arena.kiln.test ${webHost(relayOne)}`,
            `CNAME site.kiln.test ${webHost(relayOne)}`,
          ])
        })
    )

    it.effect(
      "reconnects only approved, identical copies when a move strips comments",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* routedAddress
          assert.isNull(
            yield* addRoutes(server, [
              "site.kiln.test",
              "other.kiln.test",
              "proxy.kiln.test",
              "manual.kiln.test",
            ])
          )
          cloudflare.transfer([destination], "unmarked")
          cloudflare.edited("other.kiln.test", { content: "another.test" })
          cloudflare.edited("proxy.kiln.test", { proxied: true })
          cloudflare.edited("manual.kiln.test", {
            comment: "Managed elsewhere",
          })
          const copied = cloudflare.records()
          yield* Effect.promise(() =>
            reconnect(destination.id, [destination.id])
          )
          yield* dnsWorkerPass
          assert.deepEqual(cloudflare.records(), copied)
          const statuses = yield* routeHostnames(server)
          assert.sameMembers(
            statuses
              .filter((row) => row.status === "external")
              .map((row) => row.hostname),
            ["other.kiln.test", "proxy.kiln.test", "manual.kiln.test"]
          )
          assert.equal((yield* addressOf(relayOne, serverId))?.status, "active")
          const id = yield* addressId("arena")
          yield* Effect.promise(() => removeInstanceDomainHandler({ id }))
          yield* dnsWorkerPass
          assert.isNull(yield* removeRoute(server, "site.kiln.test"))
          assert.deepEqual(cloudflare.records(), [
            `CNAME arena.kiln.test ${webHost(relayOne)}`,
            `CNAME manual.kiln.test ${webHost(relayOne)}`,
            "CNAME other.kiln.test another.test",
            `CNAME proxy.kiln.test ${webHost(relayOne)} (proxied)`,
          ])
        })
    )

    it.effect(
      "reconnects copies after a failed sync even if the cached zone list was lost",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* routedAddress
          const hostname = "site.kiln.test"
          assert.isNull(yield* addRoutes(server, [hostname]))
          const original = cloudflare.records()
          cloudflare.transfer([destination], "unmarked")
          // The old token can no longer update the route. An earlier
          // background refresh has dropped the zone from its cache.
          yield* Effect.promise(() =>
            runAppEffect(
              "Domains.sync",
              resyncAddressesEffect([], (row) => row.hostname === hostname)
            )
          )
          const status = () =>
            routeHostnames(server).pipe(
              Effect.map(
                (rows) => rows.find((row) => row.hostname === hostname)?.status
              )
            )
          assert.equal(yield* status(), "error")
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `UPDATE ${databaseTableName("domain_integration")} SET zones = '[]' WHERE id = 'cloudflare'`
          )
          yield* Effect.promise(() =>
            reconnect(destination.id, [destination.id])
          )
          yield* dnsWorkerPass
          assert.equal(yield* status(), "active")
          assert.deepEqual(cloudflare.records(), original)
        })
    )

    it.effect(
      "leaves an identical unmarked record alone without approval for that zone",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* routedAddress
          assert.isNull(yield* addRoutes(server, ["site.kiln.test"]))
          cloudflare.transfer([destination], "unmarked")
          yield* Effect.promise(() => reconnect(destination.id, [zone.id]))
          yield* dnsWorkerPass
          assert.equal(
            (yield* routeHostnames(server)).find(
              (row) => row.hostname === "site.kiln.test"
            )?.status,
            "external"
          )
        })
    )

    it.effect(
      "recreates missing records and leaves other people's records alone after a transfer",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* routedAddress
          const game = cloudflare.records()
          assert.isNull(yield* addRoutes(server, ["site.kiln.test"]))
          cloudflare.transfer([destination], false)
          cloudflare.external("site.kiln.test", "192.0.2.1")
          yield* Effect.promise(() => reconnect(destination.id))
          yield* dnsWorkerPass
          assert.deepEqual(
            cloudflare.records(),
            [...game, "A site.kiln.test 192.0.2.1"].sort()
          )
          assert.equal(
            (yield* routeHostnames(server)).find(
              (row) => row.hostname === "site.kiln.test"
            )?.status,
            "external"
          )
        })
    )

    it.effect(
      "keeps the previous credential and addresses when no single matching zone is reachable",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* routedAddress
          const before = yield* claims
          for (const zones of [
            [{ ...destination, name: "sub.kiln.test" }],
            [destination, { ...destination, id: "e".repeat(32) }],
            [
              { ...destination, name: "other.test" },
              { ...destination, id: "e".repeat(32) },
            ],
          ]) {
            cloudflare.transfer(zones, true)
            assert.isNotNull(yield* refused(() => reconnect(zone.id)))
            const saved =
              yield* loadDomainConnectionCredentialEffect("cloudflare")
            assert.equal(saved.apiToken, "api-token")
            assert.equal(saved.domains[0]?.zoneId, zone.id)
            assert.deepEqual(yield* claims, before)
          }
        })
    )

    // The website keeps answering on the name once it stops being where
    // players join: the name isn't let go for someone else to take, and it
    // points at the Relay's web proxy from then on.
    it.effect(
      "leaves the name to the route, pointed at its Relay, when the address is removed",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* routedAddress

          const id = yield* addressId("arena")
          yield* Effect.promise(() => removeInstanceDomainHandler({ id }))
          yield* dnsWorkerPass

          assert.deepEqual(cloudflare.records(), [
            `CNAME arena.kiln.test ${webHost(relayOne)}`,
          ])
          assert.isNull(yield* addressOf(relayOne, serverId))
          assert.deepEqual(yield* routeStatuses(server), {
            "arena.kiln.test": "active",
          })
          assert.deepEqual(yield* claims, {
            "arena.kiln.test": `instance ${serverId} on ${relayOne}`,
          })
        })
    )

    // Its Network page edits the route on the name players join at, the
    // switch left alone: it saves, and the name's records stay as they
    // were, never through Cloudflare's proxy.
    it.effect("changes the route on the address without proxying it", () =>
      Effect.gen(function* () {
        const cloudflare = yield* routedAddress
        const records = cloudflare.records()

        assert.isNull(
          yield* changed(() =>
            runOperationPromise(
              updateWebRoute,
              {
                ...routesOf(server),
                change: { name: "Map", targetPort: 8081 },
                route: { hostname: "arena.kiln.test" },
              },
              { user }
            )
          )
        )
        assert.deepInclude(relays.routes[serverId]?.[0], {
          name: "Map",
          targetPort: 8081,
        })
        assert.deepEqual(cloudflare.records(), records)
      })
    )

    // Undo saying the route on the name players join at was proxied puts
    // it back, never through Cloudflare's proxy.
    it.effect("puts a route back on the address without proxying it", () =>
      Effect.gen(function* () {
        const cloudflare = yield* routedAddress
        const records = cloudflare.records()

        assert.isNull(yield* removeRoute(server, "arena.kiln.test"))
        assert.isNull(
          yield* changed(() =>
            runOperationPromise(
              addWebRoute,
              {
                ...routesOf(server),
                wasProxied: true,
                route: { ...route, hostname: "arena.kiln.test" },
              },
              { user }
            )
          )
        )
        assert.deepInclude(relays.routes[serverId]?.[0], {
          hostname: "arena.kiln.test",
        })
        assert.deepEqual(cloudflare.records(), records)
      })
    )

    // An address whose record Cloudflare wouldn't delete is still there, on
    // its way out. A proxied website renamed onto it, the switch left
    // alone, saves: the name players joined at takes no proxy with it.
    it.effect(
      "moves a proxied route onto an address on its way out, the switch left alone",
      () =>
        Effect.gen(function* () {
          yield* seed
          fakeCloudflare()
          yield* runs(relayOne, gameServer(serverId))
          yield* addAddress(relayOne, serverId, "arena")
          assert.isNull(
            yield* changed(() =>
              runOperationPromise(
                addWebRoute,
                {
                  ...routesOf(server),
                  proxied: true,
                  route: { ...route, hostname: "site.kiln.test" },
                },
                { user }
              )
            )
          )
          yield* markAddressesRemovingEffect([yield* addressId("arena")])

          assert.isNull(
            yield* changed(() =>
              runOperationPromise(
                updateWebRoute,
                {
                  ...routesOf(server),
                  change: { hostname: "arena.kiln.test" },
                  route: { hostname: "site.kiln.test" },
                },
                { user }
              )
            )
          )
          assert.deepInclude(relays.routes[serverId]?.[0], {
            hostname: "arena.kiln.test",
          })
        })
    )
  })
})

describeMysql("a game server's address when its game port moves", () => {
  layer(TestDatabase)((it) => {
    // A save can move the game port on the Relay and never answer Hearth,
    // which then never tells DNS. Naming that public port again finds it
    // already there, and still has to bring the address in line.
    it.effect(
      "follows a public port named again after a save Hearth never heard back from",
      () =>
        Effect.gen(function* () {
          yield* seed
          const cloudflare = fakeCloudflare()
          yield* runs(relayOne, gameServer(serverId))
          const directory = yield* InstanceDirectory
          yield* directory.claim("server", serverId, relayOne)
          yield* addAddress(relayOne, serverId, "arena")
          assert.include(
            cloudflare.records(),
            "SRV _minecraft._tcp.arena.kiln.test 25565 arena.kiln.test"
          )

          // The Relay has it at 25566 now; nothing told Hearth's DNS.
          relays.instances[relayOne] = [
            gameServer(serverId, {
              connectAddress: "203.0.113.10:25566",
              managedByRelay: true,
              ports: [
                {
                  externalPort: 25_566,
                  id: "primary",
                  internalPort: 25_565,
                  kind: "primary",
                  name: "Default Server",
                  protocol: "tcp",
                },
              ],
              publicPort: 25_566,
            }),
          ]

          const change = yield* Effect.promise(() =>
            runOperationPromise(
              updateInstancePort,
              {
                externalPort: 25_566,
                id: serverId,
                port: "primary",
                relayId: relayOne,
              },
              { user }
            )
          )

          assert.isFalse(change.changed)
          assert.include(
            cloudflare.records(),
            "SRV _minecraft._tcp.arena.kiln.test 25566 arena.kiln.test"
          )
        })
    )
  })
})

describeMysql("a game server's names when it or its Relay goes", () => {
  layer(TestDatabase)((it) => {
    // A game server with an address players join at, a web route on that
    // name, and another on a name of its own.
    const served = Effect.gen(function* () {
      yield* seed
      const cloudflare = fakeCloudflare()
      yield* runs(relayOne, gameServer(serverId))
      yield* addAddress(relayOne, serverId, "arena")
      assert.isNull(
        yield* addRoutes(server, ["arena.kiln.test", "map.kiln.test"])
      )
      assert.deepEqual(cloudflare.records(), [
        "A arena.kiln.test 203.0.113.10",
        `CNAME map.kiln.test ${webHost(relayOne)}`,
        "SRV _minecraft._tcp.arena.kiln.test 25565 arena.kiln.test",
      ])
      return cloudflare
    })

    it.effect(
      "syncs only the named instance's managed DNS when its Relay changes IP",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* served
          yield* runs(relayOne, gameServer(movedServerId))
          yield* addAddress(relayOne, movedServerId, "other")
          cloudflare.external("live.kiln.test", "203.0.113.42")
          assert.isNull(yield* addRoutes(server, ["live.kiln.test"]))
          const before = cloudflare.records()
          const sync = () =>
            runOperationPromise(
              syncInstanceDomains,
              { id: serverId, kind: "server", relayId: relayOne },
              { user }
            )
          // No public address during reconnect. Keep every record in place.
          assert.isNotNull(yield* refused(sync))
          assert.deepEqual(cloudflare.records(), before)

          relays.connected.add(relayOne)
          relays.instances[relayOne] = [
            gameServer(serverId, { publicHost: "203.0.113.25" }),
            gameServer(movedServerId, { publicHost: "203.0.113.25" }),
          ]
          // Players can use the new IP but the Relay can't serve the site yet.
          relays.withoutProxy.add(relayOne)
          assert.isNotNull(yield* refused(sync))
          assert.include(cloudflare.records(), "A arena.kiln.test 203.0.113.25")
          assert.include(
            cloudflare.records(),
            `CNAME map.kiln.test ${webHost(relayOne)}`
          )
          relays.withoutProxy.clear()
          assert.deepEqual(yield* Effect.promise(sync), { synced: 2 })
          assert.deepEqual(cloudflare.records(), [
            "A arena.kiln.test 203.0.113.25",
            "A live.kiln.test 203.0.113.42",
            "A map.kiln.test 203.0.113.25",
            "A other.kiln.test 203.0.113.10",
            "SRV _minecraft._tcp.arena.kiln.test 25565 arena.kiln.test",
            "SRV _minecraft._tcp.other.kiln.test 25565 other.kiln.test",
          ])
        })
    )

    // Moving a game server to another Relay makes a new server there. Its
    // names have to go with it: players and visitors keep the same names,
    // and none may be left held by a server that is gone.
    it.effect(
      "gives every name to the server that takes its place on another Relay",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* served
          const moved = gameServer(movedServerId, {
            connectAddress: "203.0.113.20:25566",
            publicHost: "203.0.113.20",
            publicPort: 25_566,
          })
          yield* runs(relayTwo, moved)
          const taking = {
            relayId: relayTwo,
            resourceId: movedServerId,
            resourceType: "instance",
          } as const

          // As moving a server does: its addresses, then its routes' names.
          yield* Effect.promise(() =>
            runAppEffect(
              "domains.instance.move",
              moveInstanceDomainsEffect(
                { instanceId: serverId, relayId: relayOne },
                { ...moved, relayId: relayTwo }
              )
            )
          )
          yield* Effect.promise(() =>
            runAppEffect(
              "webHostnames.move",
              moveResourceWebHostnamesEffect(server, taking)
            )
          )

          assert.deepEqual(cloudflare.records(), [
            "A arena.kiln.test 203.0.113.20",
            `CNAME map.kiln.test ${webHost(relayTwo)}`,
            "SRV _minecraft._tcp.arena.kiln.test 25566 arena.kiln.test",
          ])
          assert.deepEqual(yield* claims, {
            "arena.kiln.test": `instance ${movedServerId} on ${relayTwo}`,
            "map.kiln.test": `instance ${movedServerId} on ${relayTwo}`,
          })
          assert.strictEqual(
            (yield* addressOf(relayTwo, movedServerId))?.address,
            "arena.kiln.test"
          )
          assert.deepEqual(yield* routeStatuses(taking), {
            "arena.kiln.test": "active",
            "map.kiln.test": "active",
          })
          // Nothing is left with the old one.
          assert.isNull(yield* addressOf(relayOne, serverId))
          assert.deepEqual(yield* routeStatuses(server), {})
        })
    )

    // Removing a Relay with its records leaves nothing of it in Cloudflare
    // and no name held, even when Cloudflare refuses some deletes at first:
    // a name let go while its record remains could be given to someone
    // else under a record that still points at the old Relay.
    it.effect(
      "deletes every record and lets go of every name when its Relay is removed, finishing what Cloudflare refused",
      () =>
        Effect.gen(function* () {
          const cloudflare = yield* served
          yield* hasApp
          yield* Effect.promise(() => generateAppHostnameBestEffort(app))
          cloudflare.refusesDeleting.add("_minecraft._tcp.arena.kiln.test")
          cloudflare.refusesDeleting.add("map.kiln.test")

          // As removing a Relay does.
          yield* Effect.promise(() =>
            runAppEffect(
              "addresses.removeRelay",
              removeRelayAddressesEffect(relayOne, true)
            )
          )

          // What Cloudflare kept is still held, so nobody takes the name.
          assert.deepEqual(cloudflare.records(), [
            `CNAME map.kiln.test ${webHost(relayOne)}`,
            "SRV _minecraft._tcp.arena.kiln.test 25565 arena.kiln.test",
          ])
          assert.deepEqual(yield* claims, {
            "arena.kiln.test": `instance ${serverId} on ${relayOne}`,
            "map.kiln.test": `instance ${serverId} on ${relayOne}`,
          })

          cloudflare.refusesDeleting.clear()
          yield* dnsWorkerPass

          assert.deepEqual(cloudflare.records(), [])
          assert.deepEqual(yield* claims, {})
        })
    )
  })
})

describeMysql("an App's address", () => {
  layer(TestDatabase)((it) => {
    // A new App gets a name of Kiln's choosing before anything is served
    // there. It is the App's to give up only while no route answers on it:
    // let go under a route, the name could go to someone else while the
    // App's website still answered on it.
    it.effect(
      "is made with the App, kept while a route uses it, and given up only once none does",
      () =>
        Effect.gen(function* () {
          yield* seed
          const cloudflare = fakeCloudflare()
          yield* hasApp

          yield* Effect.promise(() => generateAppHostnameBestEffort(app))

          const [address] = yield* routeHostnames(app)
          assert.isDefined(address)
          if (!address) return
          // Two words under the default vanity domain, pointed at its Relay.
          assert.match(address.hostname, /^[a-z]+-[a-z]+(-\d+)?\.kiln\.test$/u)
          assert.deepInclude(address, {
            canRelease: true,
            generated: true,
            status: "active",
          })
          const pointed = [`CNAME ${address.hostname} ${webHost(relayOne)}`]
          assert.deepEqual(cloudflare.records(), pointed)
          assert.deepEqual(yield* claims, {
            [address.hostname]: `app ${appId} on ${relayOne}`,
          })

          // A route answers on it.
          assert.isNull(yield* addRoutes(app, [address.hostname]))
          assert.isFalse((yield* routeHostnames(app))[0]?.canRelease)
          assert.include(
            yield* refused(() => releaseWebHostnameHandler({ id: address.id })),
            "A web route uses"
          )
          assert.deepEqual(cloudflare.records(), pointed)

          // The route goes, and the address stays the App's.
          assert.isNull(yield* removeRoute(app, address.hostname))
          assert.deepEqual(cloudflare.records(), pointed)
          assert.isTrue((yield* routeHostnames(app))[0]?.canRelease)

          yield* Effect.promise(() =>
            releaseWebHostnameHandler({ id: address.id })
          )
          assert.deepEqual(cloudflare.records(), [])
          assert.deepEqual(yield* routeHostnames(app), [])
          assert.deepEqual(yield* claims, {})
        })
    )
  })
})

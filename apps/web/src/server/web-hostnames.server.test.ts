import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, afterEach, vi } from "vite-plus/test"

import { AppCache } from "@/effect/cache"
import { disposeAppRuntime } from "@/effect/runtime"
import { databaseTableName } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, selectRows } from "@/test/seed"

import { encryptWithKeyring } from "../../keyring.mjs"

import {
  reconcileResourceAddressesEffect,
  saveWebRouteHostnamesEffect,
} from "./addresses.server"
import type { DomainActor } from "./domain-access.server"

// Its Relay is offline, so where it is reached falls back to the address
// Hearth has for it.
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async () => {
    throw new Error("Relay is offline")
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"s".repeat(32)}`)

const relayId = "relay-one"
const appId = "a".repeat(12)
const owner: DomainActor = { admin: false, id: "owner" }
const collaborator: DomainActor = { admin: false, id: "collaborator" }
const admin: DomainActor = { admin: true, id: "admin" }
const app = { relayId, resourceId: appId, resourceType: "app" } as const

interface FakeRecord {
  content: string
  name: string
  proxied?: boolean
  type: string
  zoneId: string
}

// Cloudflare is the external system: zones, each a set of DNS records by ID.
function fakeCloudflare(zones: Array<{ id: string; name: string }>) {
  const records = new Map<string, FakeRecord>()
  let nextId = 0
  const success = (result: unknown) =>
    Response.json({ errors: [], result, success: true })
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? "GET"
      const [, , , , zoneId, , recordId] = url.pathname.split("/")
      if (url.pathname.endsWith("/zones")) {
        return success(zones.map((zone) => ({ ...zone, status: "active" })))
      }
      if (method === "GET") {
        const name = url.searchParams.get("name")
        return success(
          [...records]
            .filter(([, record]) => record.name === name)
            .map(([id, record]) => ({ id, ...record }))
        )
      }
      const create = (body: Omit<FakeRecord, "zoneId">) => {
        nextId += 1
        const id = `record-${nextId}`
        records.set(id, { ...body, zoneId: zoneId ?? "" })
        return { id, name: body.name, type: body.type }
      }
      if (method === "POST" && recordId === "batch") {
        const batch = JSON.parse(String(init?.body)) as {
          deletes: Array<{ id: string }>
          posts: Array<FakeRecord>
        }
        for (const { id } of batch.deletes) records.delete(id)
        return success({ posts: batch.posts.map(create) })
      }
      if (method === "DELETE") {
        records.delete(recordId ?? "")
        return success({ id: recordId })
      }
      const body = JSON.parse(String(init?.body)) as FakeRecord
      if (method === "POST") return success(create(body))
      records.set(recordId ?? "", { ...body, zoneId: zoneId ?? "" })
      return success({ id: recordId, name: body.name, type: body.type })
    })
  )
  return {
    /** Every record, as `TYPE name content`. */
    records: () =>
      [...records.values()]
        .map((record) => `${record.type} ${record.name} ${record.content}`)
        .sort(),
    seed: (record: FakeRecord) => {
      nextId += 1
      records.set(`manual-${nextId}`, record)
    },
  }
}

const insertConnection = (
  id: string,
  ownerId: string | null,
  zone: { id: string; name: string }
) =>
  insertRows("domain_integration", {
    id,
    provider: "cloudflare",
    owner_id: ownerId,
    name: id,
    api_token_ciphertext: encryptWithKeyring(
      `token-${id}`,
      betterAuthSecrets(),
      "kiln-cloudflare-api-token"
    ),
    blacklist_patterns: "[]",
    zones: JSON.stringify([zone]),
    // Fresh, so a hostname outside its zones doesn't list them again.
    last_verified_at: Date.now(),
    created_at: 0,
    updated_at: 0,
  })

const ownerZone = { id: "z".repeat(31) + "1", name: "owner.example" }
const platformZone = { id: "z".repeat(31) + "2", name: "kiln.site" }

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId)
  yield* insertRows("app", {
    app_id: appId,
    relay_id: relayId,
    name: "Shop",
    config_ciphertext: "config",
    created_by: owner.id,
    owner_id: owner.id,
    created_at: 0,
    updated_at: 0,
  })
  yield* insertConnection("owner1", owner.id, ownerZone)
  yield* insertConnection("cloudflare", null, platformZone)
  yield* insertRows("domain", {
    domain: "play.kiln.site",
    integration_id: "cloudflare",
    zone_id: platformZone.id,
    zone_name: platformZone.name,
    is_default: true,
    enabled: true,
    created_at: 0,
    updated_at: 0,
  })
})

// Saves the app's hostnames, then brings its DNS records in line.
const save = (actor: DomainActor, hostnames: Array<string>) =>
  saveWebRouteHostnamesEffect(
    { actor, hostnames, resource: app },
    Effect.void
  ).pipe(Effect.andThen(reconcileResourceAddressesEffect(app)))

const hostnameStatuses = Effect.map(
  selectRows<{ hostname: string; status: string }>("instance_address"),
  (rows) => Object.fromEntries(rows.map((row) => [row.hostname, row.status]))
)

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(() => disposeAppRuntime())

// Reconciling refreshes the connect addresses Hearth caches.
const disabledCache = Layer.succeed(AppCache)({
  backend: "disabled",
  enabled: false,
  get: () => Effect.succeed(undefined),
  remove: () => Effect.void,
  set: () => Effect.void,
})

describeMysql("web route hostnames", () => {
  layer(Layer.merge(TestDatabase, disabledCache))((it) => {
    it.effect(
      "adds its A record beside a name's mail records, and leaves them when it goes",
      () =>
        Effect.gen(function* () {
          yield* seed
          const cloudflare = fakeCloudflare([ownerZone])
          for (const [type, content] of [
            ["MX", "route1.mx.cloudflare.net"],
            ["TXT", "v=spf1 include:_spf.mx.cloudflare.net ~all"],
          ] as const) {
            cloudflare.seed({
              content,
              name: "shop.owner.example",
              type,
              zoneId: ownerZone.id,
            })
          }
          const mail = [
            "MX shop.owner.example route1.mx.cloudflare.net",
            "TXT shop.owner.example v=spf1 include:_spf.mx.cloudflare.net ~all",
          ]

          // A CNAME can't share its name, so Kiln leaves the name alone.
          yield* save(owner, ["shop.owner.example"])
          assert.deepEqual(yield* hostnameStatuses, {
            "shop.owner.example": "external",
          })
          assert.deepEqual(cloudflare.records(), mail)
          yield* save(owner, [])

          // An A record can.
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `UPDATE \`${databaseTableName("relay")}\`
                SET hostname = '203.0.113.10'
              WHERE id = '${relayId}'`
          )
          yield* save(owner, ["shop.owner.example"])
          assert.deepEqual(yield* hostnameStatuses, {
            "shop.owner.example": "active",
          })
          assert.deepEqual(cloudflare.records(), [
            "A shop.owner.example 203.0.113.10",
            ...mail,
          ])

          yield* save(owner, [])
          assert.deepEqual(cloudflare.records(), mail)
        })
    )

    it.effect("uses an owner's Cloudflare connection only for its owner", () =>
      Effect.gen(function* () {
        yield* seed
        const cloudflare = fakeCloudflare([ownerZone, platformZone])

        // Someone the owner shares the app with can't publish names in
        // the owner's zones, nor in the platform's beyond its vanity
        // domains, and a name nobody's connection reaches is theirs to
        // point.
        yield* save(collaborator, [
          "login.owner.example",
          "status.kiln.site",
          "deep.name.play.kiln.site",
          "shop.elsewhere.example",
        ])
        assert.deepEqual(cloudflare.records(), [])
        assert.deepEqual(yield* hostnameStatuses, {})

        // A name under the platform's vanity domain is anyone's to take.
        yield* save(collaborator, ["shop.play.kiln.site"])
        assert.deepEqual(cloudflare.records(), [
          "CNAME shop.play.kiln.site relay-one.relay.test",
        ])

        // A platform administrator may use the platform's whole zone.
        yield* save(admin, ["shop.play.kiln.site", "status.kiln.site"])
        assert.deepEqual(cloudflare.records(), [
          "CNAME shop.play.kiln.site relay-one.relay.test",
          "CNAME status.kiln.site relay-one.relay.test",
        ])
      })
    )
  })
})

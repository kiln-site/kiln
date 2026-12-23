import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, afterEach, vi } from "vite-plus/test"

import { AppCache } from "@/effect/cache"
import { disposeAppRuntime, runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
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

import type { WebHostnameResource } from "@/effect/addresses"
import { loadPrimaryAddressEffect } from "@/effect/primary-addresses"

import type { DomainActor } from "./domain-access.server"
import {
  loadWebHostnameByNameEffect,
  type ExistingWebRecord,
} from "@/effect/addresses"

import {
  adoptableWebHostnamesEffect,
  adoptExistingWebRecordEffect,
  reconcileResourceAddressesEffect,
  saveWebRouteHostnamesEffect,
} from "./addresses.server"
import {
  getRouteDomainSuffixesHandler,
  saveDomainConnectionHandler,
} from "./domain-settings.server"
import { addDatabaseName, updateDatabaseName } from "./database-public.server"
import {
  getResourceWebHostnamesHandler,
  releaseWebHostnameHandler,
} from "./web-hostname-access.server"
import {
  releaseKilnRoutesEffect,
  saveKilnRoutesEffect,
} from "./kiln-file-routes.server"
import {
  addWebRoute,
  removeWebRoute,
  updateWebRoute,
} from "./web-routes.server"

// Who's signed in, and what they may change, for the network page's read.
const access = vi.hoisted(() => ({ canManage: true }))
vi.mock("@/server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth")>()),
  requireEligibleResourceUser: async () => ({ id: "owner", role: "user" }),
}))
vi.mock("@/lib/access-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-control")>()),
  requireRelayPermission: async ({ permission }: { permission: string }) => {
    if (permission === "instance.network.write" && !access.canManage) {
      throw new Error("Forbidden")
    }
  },
}))

// The Relay keeps the routes it is sent. Anything else finds it offline,
// so where it is reached falls back to the address Hearth has for it.
const relay = vi.hoisted(() => ({
  // Whether it answers a read of an instance's routes, with what it last
  // took: without it, a read finds it offline.
  reads: false,
  routes: [] as Array<{ id: string; kind: string; routes: Array<object> }>,
  // A database's public access as the Relay has it, which each write it
  // is sent changes, and what it was sent.
  databasePublic: null as object | null,
  publicWrites: [] as Array<object | null>,
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { id: string; kind: string; routes: Array<object> }
  ) => {
    if (operation === "database.list") {
      return [{ database: { public: relay.databasePublic } }]
    }
    if (operation === "database.public.write") {
      const value = (
        payload as unknown as {
          public: { hostnames: Array<string>; port: number } | null
        }
      ).public
      relay.publicWrites.push(value)
      relay.databasePublic = value && {
        certificateExpiresAt: null,
        error: null,
        hostnames: value.hostnames,
        port: value.port,
        state: "open",
      }
      return { public: null }
    }
    const state = (routes: Array<object>) => ({
      compresses: true,
      edgeConnected: true,
      message: "Ready",
      proxyConnected: true,
      requiresRestart: false,
      routes: routes.map((route, index) => ({
        ...route,
        id: index.toString(16).padStart(8, "0"),
      })),
      status: "ready",
    })
    if (operation === "instance.network.routes.read" && relay.reads) {
      return state(
        [...relay.routes].reverse().find((sent) => sent.id === payload.id)
          ?.routes ?? []
      )
    }
    if (operation !== "instance.network.routes.write")
      throw new Error("Relay is offline")
    relay.routes.push(payload)
    return state(payload.routes)
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"s".repeat(32)}`)

const relayId = "relay-one"
const appId = "a".repeat(12)
const instanceId = "b".repeat(12)
const owner: DomainActor = { admin: false, id: "owner" }
const collaborator: DomainActor = { admin: false, id: "collaborator" }
const admin: DomainActor = { admin: true, id: "admin" }
const app = { relayId, resourceId: appId, resourceType: "app" } as const

interface FakeRecord {
  comment?: string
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
      // Cloudflare refuses a record whose comment is over 100 characters.
      const refusesComment = (
        writes: ReadonlyArray<Pick<FakeRecord, "comment">>
      ) =>
        writes.some((write) => (write.comment?.length ?? 0) > 100)
          ? Response.json(
              {
                errors: [
                  {
                    code: 9_100,
                    message:
                      "DNS record comment exceeds the maximum length of 100 characters.",
                  },
                ],
              },
              { status: 400 }
            )
          : null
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
        const refused = refusesComment(batch.posts)
        if (refused) return refused
        for (const { id } of batch.deletes) records.delete(id)
        return success({ posts: batch.posts.map(create) })
      }
      if (method === "POST") {
        const body = JSON.parse(String(init?.body)) as FakeRecord
        return refusesComment([body]) ?? success(create(body))
      }
      if (method === "DELETE") {
        records.delete(recordId ?? "")
        return success({ id: recordId })
      }
      const body = JSON.parse(String(init?.body)) as FakeRecord
      const refused = refusesComment([body])
      if (refused) return refused
      records.set(recordId ?? "", { ...body, zoneId: zoneId ?? "" })
      return success({ id: recordId, name: body.name, type: body.type })
    })
  )
  return {
    /** `name → content` for every record. */
    dns: () =>
      Object.fromEntries(
        [...records.values()].map((record) => [record.name, record.content])
      ),
    /** Every record, as `TYPE name content`, proxied ones marked. */
    records: () =>
      [...records.values()]
        .map(
          (record) =>
            `${record.type} ${record.name} ${record.content}${record.proxied ? " (proxied)" : ""}`
        )
        .sort(),
    seed: (record: FakeRecord) => {
      nextId += 1
      const id = `manual-${nextId}`
      records.set(id, record)
      return id
    },
    /** Changes a record in place, as someone in Cloudflare's dashboard. */
    edit: (id: string, change: Partial<FakeRecord>) => {
      const record = records.get(id)
      if (record) records.set(id, { ...record, ...change })
    },
  }
}

const insertConnection = (connection: {
  blacklistPatterns?: Array<string>
  id: string
  ownerId: string | null
  vanity?: Array<{ domain: string; zoneId: string; zoneName: string }>
  zones: Array<{ id: string; name: string }>
}) =>
  Effect.gen(function* () {
    yield* insertRows("domain_integration", {
      id: connection.id,
      provider: "cloudflare",
      owner_id: connection.ownerId,
      name: connection.id,
      api_token_ciphertext: encryptWithKeyring(
        `token-${connection.id}`,
        betterAuthSecrets(),
        "kiln-cloudflare-api-token"
      ),
      blacklist_patterns: JSON.stringify(connection.blacklistPatterns ?? []),
      zones: JSON.stringify(connection.zones),
      // Fresh, so a hostname outside its zones doesn't list them again.
      last_verified_at: Date.now(),
      created_at: 0,
      updated_at: 0,
    })
    for (const [index, domain] of (connection.vanity ?? []).entries()) {
      yield* insertRows("domain", {
        domain: domain.domain,
        integration_id: connection.id,
        zone_id: domain.zoneId,
        zone_name: domain.zoneName,
        is_default: index === 0,
        enabled: true,
        created_at: 0,
        updated_at: 0,
      })
    }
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
  yield* insertInstance(relayId, instanceId, { owner_id: owner.id })
  yield* insertConnection({
    id: "owner1",
    ownerId: owner.id,
    zones: [ownerZone],
  })
  yield* insertConnection({
    blacklistPatterns: ["^admin$"],
    id: "cloudflare",
    ownerId: null,
    vanity: [
      {
        domain: "play.kiln.site",
        zoneId: platformZone.id,
        zoneName: platformZone.name,
      },
    ],
    zones: [platformZone],
  })
})

const server = {
  relayId,
  resourceId: instanceId,
  resourceType: "instance",
} as const

// Saving a resource's routes, as its network page does: hostnames are
// claimed before the Relay takes the routes, here `relayWrite`.
const claim = (
  actor: DomainActor,
  hostnames: Array<string>,
  resource: WebHostnameResource = app,
  relayWrite: Effect.Effect<void, string> = Effect.void
) => saveWebRouteHostnamesEffect({ actor, hostnames, resource }, relayWrite)

// And then bringing its DNS records in line.
const save = (
  actor: DomainActor,
  hostnames: Array<string>,
  resource: WebHostnameResource = app
) =>
  claim(actor, hostnames, resource).pipe(
    Effect.andThen(reconcileResourceAddressesEffect(resource))
  )

const refusal = (
  actor: DomainActor,
  hostnames: Array<string>,
  resource: WebHostnameResource = server
) =>
  claim(actor, hostnames, resource).pipe(
    Effect.flip,
    Effect.map((error) => ({
      holder:
        typeof error === "object" && error._tag === "HostnameInUseError"
          ? error.holder
          : null,
      message: typeof error === "string" ? error : error.message,
    }))
  )

// Web hostnames, as rows of the one address table: every row that isn't
// only a game server's address.
const hostnameRows = Effect.map(
  selectRows<{
    game: number
    hostname: string
    relay_id: string
    routed: number
    status: string
  }>("instance_address"),
  (rows) =>
    Object.fromEntries(
      rows
        .filter((row) => !row.game || row.routed)
        .map((row) => [row.hostname, `${row.status}@${row.relay_id.trim()}`])
    )
)

const claimedNames = Effect.map(
  selectRows<{ hostname: string }>("hostname_claim"),
  (rows) => rows.map((row) => row.hostname).sort()
)

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(() => disposeAppRuntime())

// Reconciling an instance's hostnames refreshes the connect addresses Hearth
// caches for game servers.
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
      "offers only enabled personal and platform domains in the route editor",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* insertConnection({
            id: "other",
            ownerId: "another-user",
            zones: [ownerZone],
            vanity: [
              {
                domain: "private.example",
                zoneId: ownerZone.id,
                zoneName: ownerZone.name,
              },
            ],
          })
          yield* insertConnection({
            id: "second-platform",
            ownerId: null,
            zones: [platformZone],
            vanity: [
              {
                domain: "games.kiln.site",
                zoneId: platformZone.id,
                zoneName: platformZone.name,
              },
            ],
          })
          for (const enabled of [true, false]) {
            yield* insertRows("domain", {
              domain: enabled ? "mine.owner.example" : "off.owner.example",
              integration_id: "owner1",
              zone_id: ownerZone.id,
              zone_name: ownerZone.name,
              is_default: enabled,
              enabled,
              created_at: 0,
              updated_at: 0,
            })
          }
          assert.deepEqual(
            yield* Effect.promise(() => getRouteDomainSuffixesHandler()),
            ["mine.owner.example", "games.kiln.site", "play.kiln.site"]
          )
        })
    )

    it.effect(
      "follows a personal zone transfer without any vanity domains",
      () =>
        Effect.gen(function* () {
          yield* seed
          const original = fakeCloudflare([ownerZone])
          const hostname = "shop.owner.example"
          yield* save(owner, [hostname])
          const destination = { ...ownerZone, id: "b".repeat(32) }
          const current = fakeCloudflare([destination])
          yield* Effect.promise(() =>
            saveDomainConnectionHandler({
              id: "owner1",
              apiToken: "replacement-cloudflare-token",
              name: "Shop",
              domains: [],
              platform: false,
            })
          )
          yield* reconcileResourceAddressesEffect(app)
          const row = yield* loadWebHostnameByNameEffect(hostname)
          assert.equal(row?.zoneId, destination.id)
          assert.equal(row?.status, "active")
          assert.deepEqual(current.records(), original.records())
          yield* save(owner, [])
          assert.deepEqual(current.records(), [])
          assert.isNotEmpty(original.records())
        })
    )

    it.effect(
      "discovers new zones without losing the name of a web-only zone that moved",
      () =>
        Effect.gen(function* () {
          yield* seed
          fakeCloudflare([ownerZone])
          const hostname = "shop.owner.example"
          yield* save(owner, [hostname])
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `UPDATE ${databaseTableName("domain_integration")} SET last_verified_at = NULL WHERE id = 'owner1'`
          )
          const extra = { name: "extra.example", id: "a".repeat(32) }
          fakeCloudflare([extra])
          yield* save(owner, [hostname, "app.extra.example"])
          assert.equal(
            (yield* loadWebHostnameByNameEffect("app.extra.example"))?.zoneId,
            extra.id
          )
          const destination = { ...ownerZone, id: "b".repeat(32) }
          fakeCloudflare([extra, destination])
          yield* Effect.promise(() =>
            saveDomainConnectionHandler({
              id: "owner1",
              apiToken: "replacement-cloudflare-token",
              name: "Shop",
              domains: [],
              platform: false,
            })
          )
          yield* reconcileResourceAddressesEffect(app)
          assert.equal(
            (yield* loadWebHostnameByNameEffect(hostname))?.zoneId,
            destination.id
          )
        })
    )

    it.effect("leaves a record Kiln didn't create alone", () =>
      Effect.gen(function* () {
        yield* seed
        const cloudflare = fakeCloudflare([ownerZone])
        cloudflare.seed({
          content: "198.51.100.7",
          name: "shop.owner.example",
          type: "A",
          zoneId: ownerZone.id,
        })

        yield* save(owner, ["shop.owner.example"])
        assert.deepEqual(yield* hostnameRows, {
          "shop.owner.example": "external@relay-one",
        })

        yield* save(owner, [])
        assert.deepEqual(cloudflare.dns(), {
          "shop.owner.example": "198.51.100.7",
        })
      })
    )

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
          assert.deepEqual(yield* hostnameRows, {
            "shop.owner.example": "external@relay-one",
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
          assert.deepEqual(yield* hostnameRows, {
            "shop.owner.example": "active@relay-one",
          })
          assert.deepEqual(cloudflare.records(), [
            "A shop.owner.example 203.0.113.10",
            ...mail,
          ])

          yield* save(owner, [])
          assert.deepEqual(cloudflare.records(), mail)
        })
    )

    it.effect(
      "adds its CNAME beside a domain root's mail records, which Cloudflare flattens",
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
              name: "owner.example",
              type,
              zoneId: ownerZone.id,
            })
          }
          const mail = [
            "MX owner.example route1.mx.cloudflare.net",
            "TXT owner.example v=spf1 include:_spf.mx.cloudflare.net ~all",
          ]

          yield* save(owner, ["owner.example"])
          assert.deepEqual(yield* hostnameRows, {
            "owner.example": "active@relay-one",
          })
          assert.deepEqual(cloudflare.records(), [
            "CNAME owner.example relay-one.relay.test",
            ...mail,
          ])

          yield* save(owner, [])
          assert.deepEqual(cloudflare.records(), mail)
        })
    )

    it.effect(
      "takes over an existing record only for its connection's owner, then keeps and deletes it as its own",
      () =>
        Effect.gen(function* () {
          yield* seed
          const cloudflare = fakeCloudflare([ownerZone])
          const recordId = cloudflare.seed({
            content: "otel.elsewhere.example",
            name: "shop.owner.example",
            proxied: true,
            type: "CNAME",
            zoneId: ownerZone.id,
          })
          cloudflare.seed({
            content: "v=spf1 -all",
            name: "shop.owner.example",
            type: "TXT",
            zoneId: ownerZone.id,
          })
          yield* save(owner, ["shop.owner.example"])
          const row = yield* loadWebHostnameByNameEffect("shop.owner.example")
          if (!row) return assert.fail("The hostname wasn't kept")
          const seen: ExistingWebRecord = {
            content: "otel.elsewhere.example",
            id: recordId,
            proxied: true,
            type: "CNAME",
          }
          assert.deepEqual(row.existingRecord, seen)
          // Pages offer it, and show the record, only to those who can.
          assert.isTrue(
            (yield* adoptableWebHostnamesEffect([row], owner)).has(row.id)
          )
          assert.isFalse(
            (yield* adoptableWebHostnamesEffect([row], collaborator)).has(
              row.id
            )
          )
          // Pointed elsewhere, it moves when handed over; the person is told
          // whether it will.
          const pointsAtRelay = (content: string) =>
            adoptableWebHostnamesEffect(
              [{ ...row, existingRecord: { ...seen, content } }],
              owner
            ).pipe(Effect.map((adoptable) => adoptable.get(row.id)))
          assert.isFalse(yield* pointsAtRelay(seen.content))
          assert.isTrue(yield* pointsAtRelay("relay-one.relay.test"))
          // The network page shows the record only to whoever can take it
          // over: someone who can only read the app sees neither.
          const asRead = (canManage: boolean) =>
            Effect.promise(async () => {
              access.canManage = canManage
              const { hostnames } = await getResourceWebHostnamesHandler(app)
              return hostnames.find(({ id }) => id === row.id)
            })
          const ownerView = yield* asRead(true)
          assert.isTrue(ownerView?.canAdopt)
          assert.deepEqual(ownerView?.existingRecord, seen)
          const readerView = yield* asRead(false)
          assert.isFalse(readerView?.canAdopt)
          assert.isNull(readerView?.existingRecord)
          const adopt = (actor: DomainActor, record: ExistingWebRecord) =>
            adoptExistingWebRecordEffect(row, { actor, record }).pipe(
              Effect.flip,
              Effect.map((error) => error.message)
            )

          // Someone who may change the app's routes, but doesn't own the
          // zone's connection, can't take it; nor can anyone take a record
          // other than the one they saw.
          assert.match(
            yield* adopt(collaborator, seen),
            /Only the owner of this domain's Cloudflare connection/u
          )
          assert.match(
            yield* adopt(owner, { ...seen, id: "manual-99" }),
            /changed in Cloudflare/u
          )
          // Pointed elsewhere in Cloudflare since they saw it, under the
          // same ID: not what they agreed to hand over.
          cloudflare.edit(recordId, { content: "new.elsewhere.example" })
          assert.match(yield* adopt(owner, seen), /changed in Cloudflare/u)
          assert.deepEqual(cloudflare.records(), [
            "CNAME shop.owner.example new.elsewhere.example (proxied)",
            "TXT shop.owner.example v=spf1 -all",
          ])
          // What Kiln shows for it is read again.
          const reread =
            yield* loadWebHostnameByNameEffect("shop.owner.example")
          assert.equal(reread?.existingRecord?.content, "new.elsewhere.example")
          cloudflare.edit(recordId, { content: "otel.elsewhere.example" })
          assert.deepEqual(yield* hostnameRows, {
            "shop.owner.example": "external@relay-one",
          })

          yield* adoptExistingWebRecordEffect(row, {
            actor: owner,
            record: seen,
          })
          assert.deepEqual(yield* hostnameRows, {
            "shop.owner.example": "active@relay-one",
          })
          // Pointed at the Relay, still proxied; the other record stays.
          assert.deepEqual(cloudflare.records(), [
            "CNAME shop.owner.example relay-one.relay.test (proxied)",
            "TXT shop.owner.example v=spf1 -all",
          ])

          // Removing the route deletes the record Kiln took over, and only
          // that one.
          yield* save(owner, [])
          assert.deepEqual(cloudflare.records(), [
            "TXT shop.owner.example v=spf1 -all",
          ])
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
        assert.deepEqual(cloudflare.dns(), {})
        assert.deepEqual(yield* hostnameRows, {})

        // A name under the platform's vanity domain is anyone's to take.
        yield* save(collaborator, ["shop.play.kiln.site"])
        assert.deepEqual(cloudflare.dns(), {
          "shop.play.kiln.site": "relay-one.relay.test",
        })

        // A platform administrator may use the platform's whole zone.
        yield* save(admin, ["shop.play.kiln.site", "status.kiln.site"])
        assert.deepEqual(cloudflare.dns(), {
          "shop.play.kiln.site": "relay-one.relay.test",
          "status.kiln.site": "relay-one.relay.test",
        })
      })
    )

    it.effect(
      "claims names before a save, refusing another resource's, and reserved or taken ones on others' vanity domains",
      () =>
        Effect.gen(function* () {
          yield* seed
          const gamesZone = { id: "z".repeat(31) + "3", name: "games.example" }
          yield* insertConnection({
            blacklistPatterns: ["^www$"],
            id: "owner2",
            ownerId: owner.id,
            vanity: [
              {
                domain: gamesZone.name,
                zoneId: gamesZone.id,
                zoneName: gamesZone.name,
              },
            ],
            zones: [gamesZone],
          })
          const cloudflare = fakeCloudflare([
            ownerZone,
            platformZone,
            gamesZone,
          ])
          cloudflare.seed({
            content: "198.51.100.7",
            name: "taken.play.kiln.site",
            type: "A",
            zoneId: platformZone.id,
          })
          yield* save(collaborator, ["shop.play.kiln.site"])

          // Whatever its case, the app's name stays the app's.
          assert.deepEqual(yield* refusal(owner, ["SHOP.play.kiln.site"]), {
            holder: app,
            message: "shop.play.kiln.site is already in use",
          })
          assert.deepEqual(
            yield* refusal(collaborator, ["admin.play.kiln.site"]),
            { holder: null, message: "admin.play.kiln.site is reserved" }
          )
          // Kiln never takes over a record it didn't make.
          assert.deepEqual(
            yield* refusal(collaborator, ["taken.play.kiln.site"]),
            { holder: null, message: "taken.play.kiln.site is already in use" }
          )
          // A person's own vanity domain reserves names from others too.
          assert.deepEqual(
            yield* refusal(collaborator, ["www.games.example"]),
            { holder: null, message: "www.games.example is reserved" }
          )
          // A refused save claims none of its names.
          assert.deepEqual(
            yield* refusal(collaborator, [
              "free.play.kiln.site",
              "admin.play.kiln.site",
            ]),
            { holder: null, message: "admin.play.kiln.site is reserved" }
          )
          assert.deepEqual(yield* claimedNames, ["shop.play.kiln.site"])

          // A free name is claimed, as are reserved ones for the domain's
          // owner: the person, or Kiln's administrators.
          yield* claim(owner, ["www.games.example"], server)
          yield* claim(
            collaborator,
            ["www.games.example", "free.play.kiln.site"],
            server
          )
          yield* claim(
            admin,
            [
              "www.games.example",
              "free.play.kiln.site",
              "admin.play.kiln.site",
            ],
            server
          )
          assert.deepEqual(yield* hostnameRows, {
            "admin.play.kiln.site": "pending@relay-one",
            "free.play.kiln.site": "pending@relay-one",
            "shop.play.kiln.site": "active@relay-one",
            "www.games.example": "pending@relay-one",
          })
          // So a second save can't take a claimed name before its routes
          // land.
          assert.deepEqual(
            yield* refusal(collaborator, ["free.play.kiln.site"], app),
            {
              holder: server,
              message: "free.play.kiln.site is already in use",
            }
          )
        })
    )

    it.effect(
      "serves a Kiln file's domains beside its owner's routes, and takes only its own away",
      () =>
        Effect.gen(function* () {
          yield* seed
          access.canManage = true
          relay.routes.length = 0
          relay.reads = true
          const cloudflare = fakeCloudflare([ownerZone, platformZone])
          const user = { id: owner.id, role: "user" } as AuthenticatedUser
          const serve = (
            domains: Array<string>,
            beside = { primary: false, proxied: false }
          ) =>
            Effect.promise(() =>
              runAppEffect(
                "kilnFile.routes.save",
                saveKilnRoutesEffect(
                  { user },
                  { id: appId, relayId },
                  {
                    routes: domains.map((hostname) => ({
                      hostname,
                      compress: true,
                      httpsRedirect: true,
                      name: "",
                      path: null,
                      redirect: null,
                      service: "app",
                      stripPrefix: true,
                      targetPort: 3000,
                      www: "none" as const,
                      ...beside,
                    })),
                    follows: true,
                  }
                )
              ).then(
                (changes) => ({ changes }),
                (cause: unknown) => ({ refused: String(cause) })
              )
            )
          const served = () =>
            (
              (relay.routes.at(-1)?.routes ?? []) as Array<{
                hostname: string
                kilnFile?: true
              }>
            ).map(
              (route) => `${route.hostname}${route.kilnFile ? " (file)" : ""}`
            )
          // A route its owner added themselves. A request can't say one is
          // the file's: that is only the file's to say.
          yield* Effect.promise(() =>
            runOperationPromise(
              addWebRoute,
              {
                ...app,
                route: {
                  hostname: "mine.owner.example",
                  compress: true,
                  httpsRedirect: true,
                  kilnFile: true,
                  name: "",
                  path: null,
                  redirect: null,
                  service: "app",
                  stripPrefix: true,
                  targetPort: 3000,
                  www: "none",
                },
              },
              { user }
            )
          )
          // And a name another instance holds.
          yield* save(owner, ["taken.owner.example"], server)

          // A file that names one it can't have is refused whole: its
          // Relay is sent nothing, and its owner's route stands.
          const sent = relay.routes.length
          const refused = yield* serve([
            "file.owner.example",
            "taken.owner.example",
          ])
          assert.property(refused, "refused")
          assert.strictEqual(relay.routes.length, sent)
          assert.deepStrictEqual(served(), ["mine.owner.example"])

          // One it can have is served beside its owner's.
          assert.deepStrictEqual(yield* serve(["file.owner.example"]), {
            changes: ["Added file.owner.example"],
          })
          assert.sameMembers(served(), [
            "mine.owner.example",
            "file.owner.example (file)",
          ])
          assert.include(cloudflare.dns(), {
            "file.owner.example": "relay-one.relay.test",
            "mine.owner.example": "relay-one.relay.test",
          })

          // A save cut off once its Relay took the routes left the name
          // unrouted and without its record: serving it again finishes it.
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `UPDATE \`${databaseTableName("instance_address")}\`
                SET routed = 0, record_id = NULL
              WHERE hostname = 'file.owner.example'`
          )
          yield* serve(["file.owner.example"])
          assert.deepInclude(
            yield* loadWebHostnameByNameEffect("file.owner.example"),
            { resourceId: appId, routed: true, status: "active" }
          )
          // Settled, a deployment that changes no route saves none.
          const unchanged = relay.routes.length
          assert.deepStrictEqual(yield* serve(["file.owner.example"]), {
            changes: [],
          })
          assert.strictEqual(relay.routes.length, unchanged)

          // Its Cloudflare switch and primary address are kept as the Add
          // Route dialog's switch and the Network page's star keep them,
          // and saved again only when the file changes them.
          const chosen = { primary: true, proxied: true }
          assert.deepStrictEqual(yield* serve(["file.owner.example"], chosen), {
            changes: [
              "file.owner.example goes through Cloudflare's proxy now",
              "file.owner.example is its primary address now",
            ],
          })
          assert.deepInclude(
            yield* loadWebHostnameByNameEffect("file.owner.example"),
            { proxied: true }
          )
          const fileRoute = (
            (relay.routes.at(-1)?.routes ?? []) as Array<{ hostname: string }>
          ).findIndex((route) => route.hostname === "file.owner.example")
          assert.deepStrictEqual(
            yield* loadPrimaryAddressEffect({ id: appId, type: "app" }),
            { kind: "route", ref: `0000000${fileRoute}` }
          )
          const chose = relay.routes.length
          assert.deepStrictEqual(yield* serve(["file.owner.example"], chosen), {
            changes: [],
          })
          assert.strictEqual(relay.routes.length, chose)
          assert.deepStrictEqual(yield* serve(["file.owner.example"]), {
            changes: [
              "file.owner.example no longer goes through Cloudflare's proxy",
            ],
          })

          // The file names it no more, and the save is cut off once its
          // Relay has let the route go: Hearth still holds the name and
          // its record. The next deployment finds nothing of the file's to
          // save, and settles the name all the same.
          const mine = (relay.routes.at(-1)?.routes ?? []).filter(
            (route) => !(route as { kilnFile?: true }).kilnFile
          )
          relay.routes.push({ id: appId, kind: "app", routes: mine })
          assert.property(cloudflare.dns(), "file.owner.example")
          assert.deepStrictEqual(yield* serve([]), { changes: [] })
          assert.deepStrictEqual(served(), ["mine.owner.example"])
          assert.notProperty(cloudflare.dns(), "file.owner.example")
          assert.property(cloudflare.dns(), "mine.owner.example")
          // Settled, a deployment of an App with no domain of the file's
          // saves no route.
          const settled = relay.routes.length
          assert.deepStrictEqual(yield* serve([]), { changes: [] })
          assert.strictEqual(relay.routes.length, settled)

          // Cut off the same way with the address Kiln made the App: it
          // stays the App's, and no longer says a route uses it.
          yield* serve(["file.owner.example"])
          yield* sql.unsafe(
            `UPDATE \`${databaseTableName("instance_address")}\`
                SET is_generated = 1
              WHERE hostname = 'file.owner.example'`
          )
          relay.routes.push({ id: appId, kind: "app", routes: mine })
          yield* serve([])
          assert.deepInclude(
            yield* loadWebHostnameByNameEffect("file.owner.example"),
            { generated: true, resourceId: appId, routed: false }
          )
          yield* sql.unsafe(
            `UPDATE \`${databaseTableName("instance_address")}\`
                SET is_generated = 0
              WHERE hostname = 'file.owner.example'`
          )

          // What the file no longer names is taken away, and nothing else.
          yield* serve(["file.owner.example"])
          assert.deepStrictEqual(yield* serve([]), {
            changes: ["Removed file.owner.example"],
          })
          assert.deepStrictEqual(served(), ["mine.owner.example"])
          assert.notProperty(cloudflare.dns(), "file.owner.example")

          // A mark left from a file the App followed before means nothing:
          // it is taken off before the App follows one again, and by a
          // save by hand, and the route stays its owner's either way.
          const marked = () =>
            relay.routes.push({
              id: appId,
              kind: "app",
              routes: mine.map((route) => ({ ...route, kilnFile: true })),
            })
          marked()
          yield* Effect.promise(() =>
            runAppEffect(
              "kilnFile.routes.release",
              releaseKilnRoutesEffect({ user }, { id: appId, relayId })
            )
          )
          assert.deepStrictEqual(served(), ["mine.owner.example"])
          marked()
          yield* Effect.promise(() =>
            runOperationPromise(
              updateWebRoute,
              {
                ...app,
                change: { name: "Mine" },
                route: { hostname: "mine.owner.example" },
              },
              { user }
            )
          )
          assert.deepStrictEqual(served(), ["mine.owner.example"])
          assert.property(cloudflare.dns(), "mine.owner.example")

          // With its owner's routes, the file's would be more than an App
          // may have: refused before a name is claimed or its Relay asked.
          relay.routes.push({
            id: appId,
            kind: "app",
            routes: Array.from({ length: 16 }, (_, index) => ({
              ...mine[0],
              hostname: `own-${index}.owner.example`,
            })),
          })
          const full = relay.routes.length
          const over = yield* serve(["extra.owner.example"])
          assert.include(
            "refused" in over ? over.refused : "",
            "more than an App may have"
          )
          assert.strictEqual(relay.routes.length, full)
          assert.isNull(
            yield* loadWebHostnameByNameEffect("extra.owner.example")
          )
          relay.reads = false
        })
    )
    it.effect(
      "changes one route as its Network page does, asking for the proxy only when it's switched",
      () =>
        Effect.gen(function* () {
          yield* seed
          access.canManage = true
          relay.routes.length = 0
          relay.reads = true
          const cloudflare = fakeCloudflare([ownerZone, platformZone])
          const user = { id: owner.id, role: "user" } as AuthenticatedUser
          const page = (run: () => Promise<unknown>) =>
            Effect.promise(() =>
              run().then(
                () => null,
                (error: Error) => error.message
              )
            )
          const routes = () =>
            (relay.routes.at(-1)?.routes ?? []) as Array<{
              hostname: string
              name: string
              www: string
            }>
          const proxied = (hostname: string) =>
            Effect.map(
              loadWebHostnameByNameEffect(hostname),
              (row) => row?.proxied ?? null
            )
          // Cloudflare already has a record under one www name, so Kiln
          // keeps none of its own there; another instance holds a name.
          cloudflare.seed({
            content: "elsewhere.example",
            name: "www.shop.owner.example",
            type: "CNAME",
            zoneId: ownerZone.id,
          })
          yield* save(owner, ["taken.owner.example"], server)

          // Added with the switch on, for a name Kiln keeps.
          assert.isNull(
            yield* page(() =>
              runOperationPromise(
                addWebRoute,
                {
                  ...app,
                  proxied: true,
                  route: {
                    hostname: "shop.owner.example",
                    compress: true,
                    httpsRedirect: true,
                    name: "",
                    path: null,
                    redirect: null,
                    service: "app",
                    stripPrefix: true,
                    targetPort: 3000,
                    www: "none",
                  },
                },
                { user }
              )
            )
          )
          assert.isTrue(yield* proxied("shop.owner.example"))
          // The page knows it by the ID its Relay gave it.
          const edit = (change: object) =>
            page(() =>
              runOperationPromise(
                updateWebRoute,
                { ...app, change, route: { id: "00000000" } },
                { user }
              )
            )

          // Edited with the switch left alone, it serves its www name too:
          // that name follows it where Kiln can, and the record Cloudflare
          // had stays as it was.
          assert.isNull(yield* edit({ www: "serve" }))
          assert.deepInclude(routes()[0], { www: "serve" })
          assert.include(
            cloudflare.records(),
            "CNAME www.shop.owner.example elsewhere.example"
          )

          // Renamed, the new name is claimed and the old let go by the same
          // save, and the new names go through the proxy as it did.
          assert.isNull(yield* edit({ hostname: "store.owner.example" }))
          assert.deepStrictEqual(
            routes().map((route) => route.hostname),
            ["store.owner.example"]
          )
          assert.deepStrictEqual(yield* claimedNames, [
            "store.owner.example",
            "taken.owner.example",
            "www.store.owner.example",
          ])
          assert.isTrue(yield* proxied("store.owner.example"))
          assert.isTrue(yield* proxied("www.store.owner.example"))
          assert.notProperty(cloudflare.dns(), "shop.owner.example")

          // A name the App holds keeps its switch, whatever route comes to
          // answer on it: a proxied route moved onto a DNS-only name, with
          // the switch left alone, leaves that name DNS-only.
          const add = (hostname: string, switched?: boolean) =>
            page(() =>
              runOperationPromise(
                addWebRoute,
                {
                  ...app,
                  ...(switched === undefined ? {} : { proxied: switched }),
                  route: {
                    hostname,
                    compress: true,
                    httpsRedirect: true,
                    name: "",
                    path: null,
                    redirect: null,
                    service: "app",
                    stripPrefix: true,
                    targetPort: 3000,
                    www: "none",
                  },
                },
                { user }
              )
            )
          assert.isNull(yield* add("plain.owner.example"))
          assert.isNull(yield* add("fast.owner.example", true))
          assert.isFalse(yield* proxied("plain.owner.example"))
          assert.isTrue(yield* proxied("fast.owner.example"))
          assert.isNull(
            yield* page(() =>
              runOperationPromise(
                updateWebRoute,
                {
                  ...app,
                  change: { hostname: "plain.owner.example", path: "/fast" },
                  route: { id: "00000002" },
                },
                { user }
              )
            )
          )
          assert.deepStrictEqual(
            routes().map((route) => route.hostname),
            [
              "store.owner.example",
              "plain.owner.example",
              "plain.owner.example",
            ]
          )
          assert.isFalse(yield* proxied("plain.owner.example"))

          // A name another instance holds is refused, and nothing changes.
          const before = routes()
          assert.include(
            yield* edit({ hostname: "taken.owner.example" }),
            "taken.owner.example"
          )
          assert.deepStrictEqual(routes(), before)

          // Renamed to a name Kiln keeps no record of with the switch
          // turned on by hand, it is refused once the name is claimed:
          // nothing is saved and the name is let go. Left alone, the switch
          // doesn't stop the same rename.
          assert.include(
            yield* edit({ hostname: "shop.elsewhere.example", proxied: true }),
            "Kiln doesn't manage shop.elsewhere.example"
          )
          assert.deepStrictEqual(routes(), before)
          assert.notInclude(yield* claimedNames, "shop.elsewhere.example")
          assert.isNull(
            yield* edit({ hostname: "shop.elsewhere.example", name: "Moved" })
          )
          assert.deepInclude(routes()[0], {
            hostname: "shop.elsewhere.example",
            name: "Moved",
          })

          // Removed and put back as Undo does, it is where it was: first,
          // so an App whose primary address is its first route keeps it.
          // Said to have been proxied, on a name Kiln keeps no record of,
          // it is put back without the proxy rather than refused.
          assert.isNull(
            yield* page(() =>
              runOperationPromise(
                removeWebRoute,
                { ...app, route: { id: "00000000" } },
                { user }
              )
            )
          )
          assert.isNull(
            yield* page(() =>
              runOperationPromise(
                addWebRoute,
                {
                  ...app,
                  position: 0,
                  wasProxied: true,
                  route: {
                    hostname: "shop.elsewhere.example",
                    compress: true,
                    httpsRedirect: true,
                    name: "Moved",
                    path: null,
                    redirect: null,
                    service: "app",
                    stripPrefix: true,
                    targetPort: 3000,
                    www: "none",
                  },
                },
                { user }
              )
            )
          )
          assert.deepStrictEqual(
            routes().map((route) => route.hostname),
            [
              "shop.elsewhere.example",
              "plain.owner.example",
              "plain.owner.example",
            ]
          )
          assert.isNull(yield* proxied("shop.elsewhere.example"))
          relay.reads = false
        })
    )

    // Removing a route deletes its record and lets its name go before
    // Undo can be clicked, so Undo says whether it was proxied.
    it.effect(
      "puts a proxied route back through the proxy once its record is gone",
      () =>
        Effect.gen(function* () {
          yield* seed
          access.canManage = true
          relay.routes.length = 0
          relay.reads = true
          const cloudflare = fakeCloudflare([ownerZone, platformZone])
          const user = { id: owner.id, role: "user" } as AuthenticatedUser
          const route = {
            hostname: "shop.owner.example",
            compress: true,
            httpsRedirect: true,
            name: "",
            path: null,
            redirect: null,
            service: "app",
            stripPrefix: true,
            targetPort: 3000,
            www: "serve" as const,
          }
          const add = (input: object) =>
            Effect.promise(() =>
              runOperationPromise(
                addWebRoute,
                { ...app, route, ...input },
                { user }
              )
            )
          yield* add({ proxied: true })
          yield* Effect.promise(() =>
            runOperationPromise(
              removeWebRoute,
              { ...app, route: { hostname: route.hostname } },
              { user }
            )
          )
          assert.deepStrictEqual(cloudflare.records(), [])
          assert.deepStrictEqual(yield* claimedNames, [])

          yield* add({ position: 0, wasProxied: true })
          assert.deepStrictEqual(
            cloudflare.records().map((record) => record.split(" ").at(-1)),
            ["(proxied)", "(proxied)"]
          )

          // A plain add of a name nothing held starts DNS-only, as before.
          yield* Effect.promise(() =>
            runOperationPromise(
              removeWebRoute,
              { ...app, route: { hostname: route.hostname } },
              { user }
            )
          )
          yield* add({})
          assert.deepStrictEqual(
            cloudflare
              .records()
              .filter((record) => record.endsWith("(proxied)")),
            []
          )
          relay.reads = false
        })
    )

    it.effect(
      "opens a database with its first domain, gives its Relay each one after, and closes it with its last",
      () =>
        Effect.gen(function* () {
          yield* seed
          const cloudflare = fakeCloudflare([ownerZone, platformZone])
          const user = { id: owner.id, role: "user" } as AuthenticatedUser
          const database = { databaseId: "c".repeat(12), relayId }
          relay.databasePublic = null
          relay.publicWrites.length = 0
          const run = (start: () => Promise<unknown>) =>
            Effect.promise(() =>
              start().then(
                () => "done",
                (error: Error) => error.message
              )
            )
          const add = (name: {
            hostname?: string
            opensAt?: number
            port?: number
          }) =>
            run(() =>
              runOperationPromise(
                addDatabaseName,
                { ...database, ...name },
                { user }
              )
            )
          const update = (
            hostname: string,
            change: { hostname?: string; port?: number }
          ) =>
            run(() =>
              runOperationPromise(
                updateDatabaseName,
                { ...database, change, hostname },
                { user }
              )
            )
          const release = (hostname: string) =>
            Effect.gen(function* () {
              const row = yield* loadWebHostnameByNameEffect(hostname)
              return yield* run(() =>
                releaseWebHostnameHandler({ id: String(row?.id) })
              )
            })

          // Its first domain, generated here, opens it, at the port its
          // form shows a closed one.
          assert.strictEqual(yield* add({ opensAt: 25_432 }), "done")
          const [first] = relay.publicWrites as Array<{
            hostnames: Array<string>
          }>
          const generated = String(first?.hostnames[0])
          assert.match(generated, /\.play\.kiln\.site$/u)
          assert.deepStrictEqual(relay.publicWrites, [
            { hostnames: [generated], port: 25_432 },
          ])

          // Another goes to its Relay with the first, for one certificate,
          // and points at the Relay. A form opened while it was closed
          // still says where to open it: it keeps the port it has.
          assert.strictEqual(
            yield* add({ hostname: "db.owner.example", opensAt: 5_432 }),
            "done"
          )
          assert.deepStrictEqual(relay.publicWrites.at(-1), {
            hostnames: ["db.owner.example", generated].sort(),
            port: 25_432,
          })
          assert.deepStrictEqual(cloudflare.dns(), {
            "db.owner.example": "relay-one.relay.test",
            [generated]: "relay-one.relay.test",
          })

          // Renamed, its new name is claimed and its old let go together,
          // at the port it has, and the other stays.
          assert.strictEqual(
            yield* update("db.owner.example", {
              hostname: "data.owner.example",
            }),
            "done"
          )
          assert.deepInclude(relay.databasePublic as object | null, {
            hostnames: ["data.owner.example", generated].sort(),
            port: 25_432,
          })
          assert.deepStrictEqual(cloudflare.dns(), {
            "data.owner.example": "relay-one.relay.test",
            [generated]: "relay-one.relay.test",
          })
          assert.notInclude(yield* claimedNames, "db.owner.example")

          // A name another instance holds is refused, and its names stay.
          yield* save(owner, ["taken.owner.example"], server)
          assert.include(
            yield* update("data.owner.example", {
              hostname: "taken.owner.example",
            }),
            "taken.owner.example"
          )
          assert.isNotNull(
            yield* loadWebHostnameByNameEffect("data.owner.example")
          )
          assert.deepInclude(
            yield* loadWebHostnameByNameEffect("taken.owner.example"),
            { resourceType: "instance" }
          )
          // Its Relay has what it had.
          assert.deepInclude(relay.databasePublic as object | null, {
            hostnames: ["data.owner.example", generated].sort(),
            port: 25_432,
          })

          // Its port moves for every name, named or not.
          assert.strictEqual(
            yield* update("data.owner.example", { port: 25_433 }),
            "done"
          )
          assert.deepInclude(relay.databasePublic as object | null, {
            hostnames: ["data.owner.example", generated].sort(),
            port: 25_433,
          })

          // Deleting one on the Domains page takes it off its Relay first.
          assert.strictEqual(yield* release(generated), "done")
          assert.deepStrictEqual(relay.publicWrites.at(-1), {
            hostnames: ["data.owner.example"],
            port: 25_433,
          })
          assert.isNull(yield* loadWebHostnameByNameEffect(generated))
          assert.deepStrictEqual(cloudflare.dns(), {
            "data.owner.example": "relay-one.relay.test",
            "taken.owner.example": "relay-one.relay.test",
          })

          // Deleting its last closes it, gate first, then the name goes.
          assert.strictEqual(yield* release("data.owner.example"), "done")
          assert.isNull(relay.publicWrites.at(-1))
          assert.isNull(
            yield* loadWebHostnameByNameEffect("data.owner.example")
          )
          assert.deepStrictEqual(cloudflare.dns(), {
            "taken.owner.example": "relay-one.relay.test",
          })
        })
    )
  })
})

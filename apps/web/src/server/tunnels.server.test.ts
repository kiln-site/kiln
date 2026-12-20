import { X509Certificate } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect, Layer, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { AppCacheLive } from "@/effect/cache"
import { disposeAppRuntime } from "@/effect/runtime"
import { hearthRootEffect, tunnelIssuersEffect } from "@/effect/tunnel-https"
import { createTunnelDefinitionEffect } from "@/effect/tunnels"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import { reconcileDueDnsEffect } from "@/lib/dns-worker.server"
import { rewriteTailscaleDns } from "@/lib/tunnel-dns.server"
import { runOperationPromise } from "@/operations/operation"
import { operationsAtRest } from "@/operations/test/at-rest"
import { testOperationsEngine } from "@/operations/test/engine"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

import {
  approveTunnelHttpsOperation,
  addTunnelAliasOperation,
  saveTunnelOperation,
  connectTunnelOperation,
  createTunnelOperation,
  loadTunnelCredential,
  readTunnels,
  renameTunnelMemberOperation,
} from "./tunnels.server"

// The Relays and the Tailscale API are the fakes. Each Relay keeps its
// gateways as it would (`tunnel.*`, its own name for one), with addresses for
// what each connects, and undoes a gateway it couldn't make itself. Tailscale
// keeps a device for each gateway logged in with a key it made.
const fake = vi.hoisted(() => ({
  certificates: new Map<string, Array<{ chain: string; memberId: string }>>(),
  dns: new Map<string, string[]>(),
  away: new Set<string>(),
  reconnecting: new Set<string>(),
  devices: new Set<string>(),
  failDns: false,
  failSnapshot: false,
  // A new gateway logs in, then its Relay gives up and removes the rest.
  failNewApply: false,
  gateways: new Map<string, Map<string, Record<string, unknown>>>(),
  instances: new Map<string, Array<string>>(),
  nextSubnet: 10,
}))

const gatewaysOn = (relayId: string) => {
  const gateways = fake.gateways.get(relayId) ?? new Map()
  fake.gateways.set(relayId, gateways)
  return gateways
}

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnectionFailing: (id: string) => fake.reconnecting.has(id),
  relayRpc: async (
    relay: { id: string },
    operation: string,
    payload: Record<string, unknown>
  ) => {
    if (fake.away.has(relay.id)) throw new Error("Relay offline")
    const gateways = gatewaysOn(relay.id)
    switch (operation) {
      case "relay.snapshot":
        if (fake.failSnapshot) throw new Error("Snapshot unavailable")
        return {
          instances: (fake.instances.get(relay.id) ?? []).map((id) => ({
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
            managedByRelay: true,
            name: `Survival ${id.slice(0, 2)}`,
            observedState: "running",
            publicHost: "203.0.113.10",
            publicPort: 25_565,
            service: id,
            status: "running",
            version: "1.21.11",
          })),
          node: {
            arch: "arm64",
            connectedAt: "2026-01-01T00:00:00.000Z",
            cpu: { cores: 4, loadPercent: 0 },
            docker: { available: true, version: "test" },
            id: relay.id,
            memory: { totalBytes: 1, usedBytes: 0 },
            name: "Relay",
            platform: "linux",
            storage: { totalBytes: 1, usedBytes: 0 },
            version: "test",
          },
        }
      case "tunnel.list":
        return [...gateways.values()].filter(
          (gateway) => !gateway.removalPending
        )
      case "tunnel.state":
        return [...gateways.values()].map((gateway) => ({
          bindings: (gateway.bindings as Array<object>).map((binding) => ({
            ...binding,
            frozen: false,
          })),
          id: gateway.id,
          removalPending: Boolean(gateway.removalPending),
          tailnetId: gateway.tailnetId,
        }))
      case "tunnel.apply": {
        const id = payload.id as string
        const existing = gateways.get(id)
        if (!existing && !payload.authKey) {
          throw new Error("An auth key is required to install Tailscale")
        }
        if (!existing && fake.failNewApply) {
          fake.devices.add(payload.hostname as string)
          throw new Error(
            "iptables v1.8.11 (legacy): can't initialize iptables table `filter'"
          )
        }
        const subnet =
          (existing?.subnet as string | undefined) ??
          `10.${fake.nextSubnet++}.0.0/24`
        const prefix = subnet.split(".").slice(0, 3).join(".")
        const gateway = {
          bindings: (
            payload.bindings as Array<{ enabled: boolean; memberId: string }>
          ).map((binding, index) => ({
            ...binding,
            address: `${prefix}.${index + 10}`,
          })),
          brick: {
            id: "tailscale",
            images: {
              dns: "coredns/coredns:1.14.7",
              tailscale: "tailscale/tailscale:stable",
            },
            revision: 1,
            source: null,
          },
          components: { coreDnsRunning: true, tailscaleRunning: true },
          domains: payload.domains,
          hostname: payload.hostname,
          id,
          name: payload.name,
          observedState: "running",
          status: {
            connected: true,
            ipv4Address: `100.64.0.${fake.nextSubnet}`,
            ipv6Address: null,
            message: null,
          },
          subnet,
          tailnetId: payload.tailnetId,
        }
        gateways.set(id, gateway)
        if (!existing) fake.devices.add(payload.hostname as string)
        return gateway
      }
      case "tunnel.remove": {
        const id = payload.id as string
        const gateway = gateways.get(id)
        if (!gateway) return { id, removed: false }
        if (payload.mode === "prepare") gateway.removalPending = true
        if (payload.mode === "rollback") gateway.removalPending = false
        if (payload.mode === "commit") {
          gateways.delete(id)
          // The Relay logs it out, unless Tailscale already deleted it.
          fake.devices.delete(gateway.hostname as string)
        }
        return { id, removed: payload.mode === "commit" }
      }
      case "tunnel.dns": {
        fake.dns.set(
          relay.id,
          (payload.records as Array<{ name: string }>).map(
            (record) => record.name
          )
        )
        fake.certificates.set(
          relay.id,
          payload.certificates as Array<{ chain: string; memberId: string }>
        )
        if (fake.failDns) throw new Error("CoreDNS could not be reached")
        return { httpsError: null }
      }
      default:
        throw new Error(`Unexpected Relay request ${operation}`)
    }
  },
}))

vi.mock("@/effect/tailscale-api", async (importOriginal) => {
  const { Effect } = await import("effect")
  return {
    ...(await importOriginal<typeof import("@/effect/tailscale-api")>()),
    verifyTailscaleOAuthCredentialEffect: (
      clientId: string,
      _secret: string,
      tags: string[]
    ) => Effect.succeed({ clientId, scopes: [], tags }),
    createTailscaleNodeAuthKeyEffect: () =>
      Effect.succeed("tskey-auth-kTest1234CNTRL-abcdefghijklmnop"),
    removeTailscaleControlPlaneDeviceEffect: (
      _credential: unknown,
      gateway: { hostname: string }
    ) =>
      Effect.sync(() => {
        fake.devices.delete(gateway.hostname)
      }),
    syncTailscaleControlPlaneEffect: () => Effect.succeed({ resolvers: [] }),
  }
})

// Kiln's own catalog, with its Tailscale tunnel Brick.
vi.mock("@/server/brick-catalogs.server", async (importOriginal) => {
  const { brickSchema } = await import("@workspace/contracts")
  return {
    ...(await importOriginal<
      typeof import("@/server/brick-catalogs.server")
    >()),
    defaultBrickCatalog: async () => ({
      bricks: [
        brickSchema.parse({
          deploy: { image: "tailscale/tailscale:stable", type: "image" },
          format: "kiln.brick/v2",
          inputs: [],
          kind: "tunnel",
          metadata: {
            author: "Kiln",
            id: "tailscale",
            name: "Tailscale",
            summary: "Reach what runs on a Relay by name.",
            tags: [],
          },
          source: "https://bricks.test/tailscale.yml",
          tunnel: { dns: { image: "coredns/coredns:1.14.7" } },
          type: "tailscale",
        }),
      ],
    }),
  }
})

vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"s".repeat(32)}`)

afterAll(() => disposeAppRuntime())

const admin = vi.hoisted((): AuthenticatedUser => ({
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

const tunnelId = "a".repeat(12)
const relayOne = "1".repeat(12)
const relayTwo = "2".repeat(12)
const survival = "c".repeat(12)
const creative = "d".repeat(12)

const seed = Effect.gen(function* () {
  yield* resetDatabase
  fake.dns.clear()
  fake.certificates.clear()
  fake.away.clear()
  fake.reconnecting.clear()
  fake.devices.clear()
  fake.failDns = false
  fake.failSnapshot = false
  fake.failNewApply = false
  fake.gateways.clear()
  fake.instances = new Map([
    [relayOne, [survival, creative]],
    [relayTwo, []],
  ])
  yield* insertRelay(relayOne, { name: "Relay One" })
  yield* insertRelay(relayTwo, { name: "Relay Two" })
  yield* insertInstance(relayOne, survival, { owner_id: admin.id })
  yield* insertInstance(relayOne, creative, { owner_id: admin.id })
  yield* createTunnelDefinitionEffect(
    {
      httpsApproved: true,
      brickSource: "https://bricks.test/tailscale.yml",
      domains: ["kiln"],
      id: tunnelId,
      name: "Home",
    },
    { clientId: "tailscale-client", scopes: [], tags: ["tag:kiln"] },
    "tailscale-client-secret-0123456789",
    admin.id
  )
})

// Connecting one, or disconnecting it, as its Network tab does.
const connect = (memberId: string, connected = true) =>
  Effect.promise(() =>
    runOperationPromise(
      connectTunnelOperation,
      {
        connected,
        memberId: `instance:${memberId}`,
        relayId: relayOne,
        tunnelId,
      },
      { user: admin }
    ).then(
      () => null,
      (error: unknown) =>
        error instanceof Error ? error.message : String(error)
    )
  )

// What an operation said went wrong, or null once it's done.
const outcome = (run: () => Promise<unknown>) =>
  Effect.promise(() =>
    run().then(
      () => null,
      (error: unknown) =>
        error instanceof Error ? error.message : String(error)
    )
  )

const gatewayRows = selectRows<{ id: string; relay_id: string }>(
  "tunnel_gateway"
)
const nameRows = selectRows<{
  domain: string
  generated_for: string | null
  id: string
  label: string
  member_id: string
}>("tunnel_name")

const dnsPass = Effect.gen(function* () {
  yield* reconcileDueDnsEffect
  yield* selectRows<{ state: string }>("operation").pipe(
    Effect.repeat({
      schedule: Schedule.spaced("100 millis"),
      until: operationsAtRest,
    }),
    Effect.timeout("45 seconds")
  )
}).pipe(TestClock.withLive)

const engine = testOperationsEngine(rewriteTailscaleDns.layer).pipe(
  Layer.provideMerge(TestDatabase)
)

describeMysql("a tunnel's gateways", () => {
  layer(Layer.merge(engine, AppCacheLive))((it) => {
    it.effect(
      "copies a saved login only for the administrator who owns it and never returns the secret",
      () =>
        Effect.gen(function* () {
          yield* seed
          const input = {
            id: "f".repeat(12),
            brick: "https://bricks.test/tailscale.yml",
            name: "Phones",
            domains: ["test"],
            reuseFrom: tunnelId,
          }
          const create = (user: AuthenticatedUser) =>
            runOperationPromise(createTunnelOperation, input, { user })
          assert.isNotNull(
            yield* outcome(() => create({ ...admin, role: "relay_creator" }))
          )
          assert.isNotNull(
            yield* outcome(() => create({ ...admin, id: "other" }))
          )
          const created = yield* Effect.promise(() => create(admin))
          const login = yield* Effect.promise(() =>
            loadTunnelCredential(input.id)
          )
          assert.deepEqual(
            login,
            yield* Effect.promise(() => loadTunnelCredential(tunnelId))
          )
          assert.notInclude(JSON.stringify(created), login.clientSecret)
          assert.isNull(yield* hearthRootEffect())
        })
    )
    it.effect(
      "requires admin approval of a creator’s exact TLDs before signing, including legacy tunnels",
      () =>
        Effect.gen(function* () {
          yield* seed
          const creator = {
            ...admin,
            id: "creator",
            role: "relay_creator",
          } as const
          yield* insertUser(creator.id, { role: creator.role })
          const id = "b".repeat(12)
          const appId = "e".repeat(12)
          yield* insertRows("app", {
            app_id: appId,
            relay_id: relayTwo,
            name: "Router",
            config_ciphertext: "unused",
            created_by: admin.id,
            created_at: 1,
            updated_at: 1,
          })
          yield* Effect.promise(() =>
            runOperationPromise(
              createTunnelOperation,
              {
                id,
                name: "Office",
                domains: ["lan"],
                brick: "https://bricks.test/tailscale.yml",
                clientId: "office-client",
                clientSecret: "office-client-secret-0123456789",
                tag: "tag:office",
              },
              { user: creator }
            )
          )
          const approve = (user: AuthenticatedUser, domains = ["lan"]) =>
            runOperationPromise(
              approveTunnelHttpsOperation,
              { id, domains },
              { user }
            )
          const attach = () =>
            runOperationPromise(
              connectTunnelOperation,
              {
                tunnelId: id,
                relayId: relayTwo,
                memberId: "app:" + appId + ":app",
                connected: true,
                label: "router",
                httpsPort: 8080,
              },
              { user: admin }
            )
          assert.isNotNull(yield* outcome(() => approve(creator)))
          assert.isNotNull(yield* outcome(() => approve(admin, ["test"])))
          assert.include((yield* outcome(attach))!, "administrator")
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE ${sql(databaseTableName("tunnel"))} SET https_root='legacy' WHERE id=${id}`
          assert.isTrue(yield* Effect.isFailure(tunnelIssuersEffect(id)))
          assert.isNull(yield* hearthRootEffect())
          // Simulate the pre-upgrade Relay already serving the App. The
          // migration queues a write. Only another worker pass after approval
          // can deliver a new chain, with no intervening membership edits.
          yield* sql`UPDATE ${sql(databaseTableName("tunnel"))} SET https_approved=1 WHERE id=${id}`
          yield* Effect.promise(attach)
          yield* sql`UPDATE ${sql(databaseTableName("tunnel"))} SET https_approved=0 WHERE id=${id}`
          yield* sql`UPDATE ${sql(databaseTableName("tunnel_gateway"))} SET dns_pending=1, dns_next_attempt_at=0 WHERE tunnel_id=${id}`
          yield* dnsPass
          assert.deepEqual(fake.certificates.get(relayTwo), [])
          yield* Effect.promise(() => approve(admin))
          yield* dnsPass
          const cert = fake.certificates.get(relayTwo)?.[0]
          assert.equal(
            new X509Certificate(cert!.chain).checkHost("router.lan"),
            "router.lan"
          )
        })
    )
    it.effect(
      "allows raw changes on overlapping legacy tunnels but pauses HTTPS until the conflict clears",
      () =>
        Effect.gen(function* () {
          yield* seed
          const appId = "e".repeat(12)
          yield* insertRows("app", {
            app_id: appId,
            relay_id: relayTwo,
            name: "Site",
            config_ciphertext: "unused",
            created_by: admin.id,
            created_at: 1,
            updated_at: 1,
          })
          yield* Effect.promise(() =>
            runOperationPromise(
              connectTunnelOperation,
              {
                tunnelId,
                relayId: relayTwo,
                memberId: "app:" + appId + ":app",
                connected: true,
                httpsPort: 8080,
              },
              { user: admin }
            )
          )
          const id = "b".repeat(12)
          yield* createTunnelDefinitionEffect(
            {
              id,
              name: "Legacy",
              brickSource: null,
              domains: ["lab.kiln"],
              httpsApproved: false,
            },
            { clientId: "legacy", scopes: [], tags: [] },
            "legacy-secret-0123456789",
            "legacy"
          )
          assert.isNull(yield* connect(survival))
          assert.isNull(yield* connect(survival, false))
          assert.deepEqual(fake.certificates.get(relayTwo), [])
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE ${sql(databaseTableName("tunnel_gateway"))} SET dns_pending=1, dns_next_attempt_at=0 WHERE tunnel_id=${tunnelId}`
          fake.certificates.clear()
          yield* dnsPass
          assert.deepEqual(fake.certificates.get(relayTwo), [])
          const [gateway] =
            yield* sql`SELECT dns_next_attempt_at,dns_last_error FROM ${sql(databaseTableName("tunnel_gateway"))} WHERE tunnel_id=${tunnelId}`
          assert.include(String(gateway!.dns_last_error), ".kiln overlaps")
          assert.isAbove(Number(gateway!.dns_next_attempt_at), Date.now())
          yield* Effect.promise(() =>
            runOperationPromise(
              saveTunnelOperation,
              { id, name: "Legacy", domains: ["test"], bindings: [] },
              { user: admin }
            )
          )
          yield* dnsPass
          const cert = fake.certificates.get(relayTwo)?.[0]
          assert.equal(
            new X509Certificate(cert!.chain).checkHost("site.kiln"),
            "site.kiln"
          )
        })
    )
    it.effect(
      "keeps one root and sends private HTTPS credentials only to the App’s Relay",
      () =>
        Effect.gen(function* () {
          yield* seed
          assert.isNull(yield* connect(survival))
          const appId = "e".repeat(12)
          yield* insertRows("app", {
            app_id: appId,
            relay_id: relayTwo,
            name: "Site",
            config_ciphertext: "unused",
            created_by: admin.id,
            created_at: 1,
            updated_at: 1,
          })
          const memberId = "app:" + appId + ":app"
          const attach = () =>
            Effect.promise(() =>
              runOperationPromise(
                connectTunnelOperation,
                {
                  tunnelId,
                  relayId: relayTwo,
                  memberId,
                  connected: true,
                  label: "site",
                  httpsPort: 8080,
                },
                { user: admin }
              )
            )
          const result = yield* attach()
          assert.deepEqual(result.tunnels[0]?.dnsPending, {})
          assert.deepEqual(fake.certificates.get(relayOne), [])
          const leaf = fake.certificates.get(relayTwo)?.[0]
          assert.equal(leaf?.memberId, memberId)
          assert.equal(
            new X509Certificate(leaf!.chain).checkHost("site.kiln"),
            "site.kiln"
          )
          const root = yield* hearthRootEffect()
          assert.isNotNull(root)
          yield* attach()
          assert.equal(yield* hearthRootEffect(), root)

          // Add an alias on another suffix without provisioning a new
          // gateway or asking the client to trust another root.
          const gatewayIds = Effect.map(
            gatewayRows,
            (rows) => new Set(rows.map((row) => row.id))
          )
          const gateways = yield* gatewayIds
          const saveDomains = (domains: string[]) =>
            Effect.promise(() =>
              runOperationPromise(
                saveTunnelOperation,
                {
                  id: tunnelId,
                  name: "Home",
                  domains,
                  bindings: [
                    {
                      memberId: "instance:" + survival,
                      relayId: relayOne,
                      enabled: true,
                    },
                    {
                      memberId,
                      relayId: relayTwo,
                      enabled: true,
                      httpsPort: 8080,
                    },
                  ],
                },
                { user: admin }
              )
            )
          yield* saveDomains(["kiln", "test"])
          yield* Effect.promise(() =>
            runOperationPromise(
              addTunnelAliasOperation,
              { tunnelId, memberId, domain: "test", label: "second" },
              { user: admin }
            )
          )
          assert.deepEqual(yield* gatewayIds, gateways)
          const chains = fake.certificates
            .get(relayTwo)!
            .map((c) => new X509Certificate(c.chain))
          assert.sameMembers(
            chains.map((c) => c.subjectAltName),
            ["DNS:second.test", "DNS:site.kiln"]
          )
          assert.equal(yield* hearthRootEffect(), root)
          yield* saveDomains(["kiln"])
          assert.lengthOf(fake.certificates.get(relayTwo)!, 1)
          assert.notInclude(fake.dns.get(relayTwo)!, "second.test")

          // Simulate a restore without the signing key. A direct member
          // must still be able to leave, with its name removed everywhere.
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE ${sql(databaseTableName("tunnel"))} SET https_issuer_ciphertext='unreadable' WHERE id=${tunnelId}`
          const direct = yield* nameRows
          const name = direct.find(
            (row) => row.member_id === "instance:" + survival
          )!
          const address = name.label + "." + name.domain
          assert.include(fake.dns.get(relayTwo)!, address)
          assert.isNull(yield* connect(creative))
          assert.isNull(yield* connect(survival, false))
          for (const relayId of [relayOne, relayTwo]) {
            assert.notInclude(fake.dns.get(relayId)!, address)
            assert.include(fake.dns.get(relayId)!, "site.kiln")
          }
          const view = yield* Effect.promise(() => readTunnels(admin))
          assert.lengthOf(Object.keys(view.tunnels[0]!.dnsPending), 1)
        })
    )

    it.effect(
      "lets a Relay Creator make a private tunnel and connect its first member while another Relay is away",
      () =>
        Effect.gen(function* () {
          yield* seed
          const creator = {
            ...admin,
            id: "creator",
            role: "relay_creator",
          } as const
          yield* insertUser(creator.id, { role: creator.role })
          yield* insertGrant({
            id: "network",
            userId: creator.id,
            relayId: relayOne,
            resourceType: "instance",
            resourceId: survival,
          })
          yield* insertRows("access_selection", {
            access_id: "network",
            selection_kind: "permission",
            selection_key: "instance.network.write",
          })
          fake.away.add(relayTwo)
          const input = {
            id: "b".repeat(12),
            name: "Work",
            domains: ["work"],
            brick: "https://bricks.test/tailscale.yml",
            clientId: "work-client",
            clientSecret: "work-client-secret-0123456789",
            tag: "tag:work",
          }
          const create = (user: AuthenticatedUser, domains = input.domains) =>
            runOperationPromise(
              createTunnelOperation,
              { ...input, domains },
              { user }
            )
          assert.isNotNull(
            yield* outcome(() => create({ ...creator, role: "user" }))
          )
          const conflict = yield* outcome(() => create(creator, ["kiln"]))
          assert.isNotNull(conflict)
          assert.notInclude(conflict!, "Home")
          const created = yield* Effect.promise(() => create(creator))
          assert.deepEqual(
            created.tunnels.map(({ id, ownerId }) => [id, ownerId]),
            [[input.id, creator.id]]
          )
          assert.deepEqual(created.unavailableRelays, [])
          assert.isTrue(created.tunnels[0]!.access.manage)
          assert.isFalse(created.tunnels[0]!.access.configure)
          const join = (id: string, member: string) =>
            runOperationPromise(
              connectTunnelOperation,
              {
                connected: true,
                memberId: `instance:${member}`,
                relayId: relayOne,
                tunnelId: id,
              },
              { user: creator }
            )
          assert.isNotNull(yield* outcome(() => join(tunnelId, survival)))
          assert.isNotNull(yield* outcome(() => join(input.id, creative)))
          const connected = yield* Effect.promise(() =>
            join(input.id, survival)
          )
          assert.deepEqual(
            connected.tunnels.map(({ id }) => id),
            [input.id]
          )
          assert.deepEqual(
            connected.tunnels[0]?.gateways.map(({ relayId }) => relayId),
            [relayOne]
          )
          assert.deepEqual(connected.unavailableRelays, [])
          fake.away.add(relayOne)
          const partial = yield* Effect.promise(() => readTunnels(creator))
          assert.deepEqual(
            partial.unavailableRelays.map(({ id }) => id),
            [relayOne]
          )
          assert.isNotNull(yield* outcome(() => join(input.id, survival)))
          const full = yield* Effect.promise(() => readTunnels(admin))
          assert.lengthOf(full.tunnels, 2)
          assert.lengthOf(full.unavailableRelays, 2)
        })
    )

    it.effect(
      "reads only granted gateways and leaves an unrelated Relay's deployments undiscovered",
      () =>
        Effect.gen(function* () {
          yield* seed
          assert.isNull(yield* connect(survival))
          const [gateway] = [...gatewaysOn(relayOne).values()]
          const otherId = "e".repeat(12)
          gatewaysOn(relayTwo).set(otherId, {
            ...gateway,
            id: otherId,
            bindings: [],
          })
          const reader = { ...admin, id: "reader", role: "user" } as const
          yield* insertUser(reader.id)
          yield* insertGrant({
            id: "read",
            userId: reader.id,
            relayId: relayOne,
            resourceType: "relay",
            resourceId: relayOne,
          })
          yield* insertRows("access_selection", {
            access_id: "read",
            selection_kind: "permission",
            selection_key: "instance.read",
          })
          const result = yield* Effect.promise(() => readTunnels(reader))
          assert.lengthOf(result.tunnels, 1)
          assert.isFalse(result.tunnels[0]!.access.manage)
          assert.isNull(result.tunnels[0]!.integration)
          assert.deepEqual(
            result.tunnels[0]!.gateways.map(({ relayId }) => relayId),
            [relayOne]
          )
          assert.deepEqual(
            (yield* gatewayRows).map(({ relay_id }) => relay_id),
            [relayOne]
          )
          const all = yield* Effect.promise(() => readTunnels(admin))
          assert.lengthOf(all.tunnels[0]!.gateways, 2)
        })
    )

    it.effect(
      "keeps an offline gateway's subnet reserved for its own tunnel",
      () =>
        Effect.gen(function* () {
          yield* seed
          assert.isNull(yield* connect(survival))
          const otherId = "e".repeat(12)
          yield* insertRows("tunnel", {
            id: otherId,
            name: "Away",
            owner_id: admin.id,
            created_at: 1,
            updated_at: 1,
          })
          yield* insertRows("tunnel_gateway", {
            id: otherId,
            tunnel_id: otherId,
            relay_id: relayTwo,
            owner_id: admin.id,
            state: JSON.stringify({ subnet: `10.${fake.nextSubnet}.0.0/24` }),
            cleanup_next_attempt_at: 1,
            observed_at: 1,
            updated_at: 1,
          })
          fake.away.add(relayTwo)
          assert.isNull(yield* connect(survival, false))
          const refused = yield* connect(creative)
          assert.include(refused ?? "", "already assigned")
          assert.strictEqual(gatewaysOn(relayOne).size, 0)
        })
    )

    it.effect(
      "keeps gateways visible when the game server snapshot fails",
      () =>
        Effect.gen(function* () {
          yield* seed
          assert.isNull(yield* connect(survival))
          fake.failSnapshot = true
          const result = yield* Effect.promise(() => readTunnels(admin))
          assert.deepEqual(result.unavailableRelays, [])
          assert.lengthOf(result.tunnels[0]!.gateways, 1)
        })
    )

    it.effect(
      "shows a reconnecting Relay as unavailable until its connection returns",
      () =>
        Effect.gen(function* () {
          yield* seed
          assert.isNull(yield* connect(survival))
          fake.reconnecting.add(relayOne)
          const partial = yield* Effect.promise(() => readTunnels(admin))
          assert.deepEqual(
            partial.unavailableRelays.map(({ id }) => id),
            [relayOne]
          )
          assert.deepEqual(partial.tunnels[0]?.gateways, [])
          fake.reconnecting.clear()
          const recovered = yield* Effect.promise(() => readTunnels(admin))
          assert.deepEqual(recovered.unavailableRelays, [])
          assert.lengthOf(recovered.tunnels[0]!.gateways, 1)
        })
    )

    // Its Relay removes what it made, but the device it logged in stays in
    // the tailnet unless Hearth takes it away.
    it.effect(
      "takes away the Tailscale device of a gateway that failed as it was made",
      () =>
        Effect.gen(function* () {
          yield* seed
          fake.failNewApply = true

          const refused = yield* connect(survival)

          assert.include(refused ?? "", "iptables")
          assert.strictEqual(gatewaysOn(relayOne).size, 0)
          assert.strictEqual(fake.devices.size, 0)
          assert.deepEqual(yield* gatewayRows, [])
        })
    )

    // A tunnel has one gateway on a Relay: the one the Relay reports there
    // is the one Hearth keeps, not one it kept from before, such as one a
    // failed connect left.
    it.effect(
      "keeps the gateway its Relay reports, in place of one it no longer has",
      () =>
        Effect.gen(function* () {
          yield* seed
          assert.isNull(yield* connect(survival))
          const [lost] = [...gatewaysOn(relayOne).values()]
          gatewaysOn(relayOne).clear()
          fake.devices.clear()

          assert.isNull(yield* connect(creative))

          const [made] = [...gatewaysOn(relayOne).values()]
          assert.notStrictEqual(made?.id, lost?.id)
          assert.deepEqual(
            (yield* gatewayRows).map(({ id, relay_id }) => [id, relay_id]),
            [[made?.id, relayOne]]
          )
        })
    )

    it.effect("leaves nothing of a gateway it couldn't finish", () =>
      Effect.gen(function* () {
        yield* seed
        fake.failDns = true

        const refused = yield* connect(survival)

        assert.include(refused ?? "", "CoreDNS could not be reached")
        assert.strictEqual(gatewaysOn(relayOne).size, 0)
        assert.strictEqual(fake.devices.size, 0)
        assert.deepEqual(yield* gatewayRows, [])
        assert.deepEqual(yield* nameRows, [])
      })
    )
    // Renaming takes the permission on the member itself, held on the Relay
    // it's connected on. Naming another Relay, where it's held, gets nowhere.
    it.effect(
      "renames for whoever may rename the member where it's connected, and nobody else",
      () =>
        Effect.gen(function* () {
          yield* seed
          assert.isNull(yield* connect(survival))
          const person = (id: string, relayId: string) =>
            Effect.gen(function* () {
              yield* insertUser(id)
              yield* insertGrant({
                id,
                relayId,
                resourceId: relayId,
                resourceType: "relay",
                userId: id,
              })
              yield* insertRows("access_selection", {
                access_id: id,
                selection_kind: "permission",
                selection_key: "instance.tunnel.rename",
              })
              return { ...admin, id, name: id, role: "user" } as const
            })
          const here = yield* person("renamer-one", relayOne)
          const elsewhere = yield* person("renamer-two", relayTwo)
          const renameAs = (user: AuthenticatedUser, relayId: string) =>
            outcome(() =>
              runOperationPromise(
                renameTunnelMemberOperation,
                {
                  label: "smp",
                  memberId: `instance:${survival}`,
                  relayId,
                  tunnelId,
                },
                { user }
              )
            )

          assert.isNotNull(yield* renameAs(elsewhere, relayOne))
          assert.include(
            (yield* renameAs(elsewhere, relayTwo)) ?? "",
            "isn't connected"
          )
          assert.deepEqual(
            (yield* nameRows).map(({ label }) => label),
            ["survival-cc"]
          )

          assert.isNull(yield* renameAs(here, relayOne))
          assert.deepEqual(
            (yield* nameRows).map(({ label }) => label),
            ["smp"]
          )
        })
    )
  })
})

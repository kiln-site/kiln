import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  relayAppSchema,
  relayInstanceSchema,
  relayManagedDatabaseSchema,
  relaySnapshotSchema,
  tunnelSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, afterEach, vi } from "vite-plus/test"

import {
  readHistory,
  restoreFields,
  compareVersions,
} from "./configuration-history.server"
import { InstanceDirectory } from "@/effect/instance-ids"
import {
  createAppRecordEffect,
  loadAppConfigEffect,
  renameAppRecordEffect,
} from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import type { AccessPermission } from "@/lib/permissions"
import { runOperationPromise } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

// The Relay control channel is the only external boundary here.
const relay = vi.hoisted(() => ({ rpc: vi.fn() }))
vi.mock("@/lib/relay-connection", () => ({
  relayConnected: () => true,
  relayRpc: relay.rpc,
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

import {
  instanceDeploy,
  instanceLimits,
  instancePower,
  instanceRename,
  removeInstancePort,
} from "./instance-verbs.server"

const relayId = "1".repeat(12)
const otherRelayId = "2".repeat(12)
const tunnelId = "7".repeat(12)
const gatewayId = "8".repeat(12)
const otherGatewayId = "9".repeat(12)
const serverId = "a".repeat(12)
const databaseId = "d".repeat(12)
const appId = "c".repeat(12)
const secret = "rcon-password-never-shown"
const source = "https://token:hunter2@bricks.example.test/private.yml"

const sessionUser = (id: string): AuthenticatedUser => ({
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  id,
  isDevelopmentBypass: false,
  name: id,
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
})

const grant = (
  userId: string,
  scope: { id: string; type: "database" | "instance" | "relay" },
  permissions: ReadonlyArray<AccessPermission>
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId,
      resourceId: scope.id,
      resourceType: scope.type,
      state: "active",
      userId,
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: id,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
  })

// As its Relay has it: with the answers it was started with and where its
// Brick came from, either of which can hold a credential.
const server = relayInstanceSchema.parse({
  brickSource: source,
  connectAddress: "play.example.test:25565",
  containerId: "container",
  desiredState: "running",
  directory: "/data/survival",
  game: "Minecraft",
  id: serverId,
  implementation: "paper",
  javaVersion: "21",
  limits: { diskBytes: 1_073_741_824, memoryBytes: 2_048 },
  name: "Survival",
  observedState: "running",
  service: "survival",
  status: "running",
  variables: { rcon_password: secret },
  version: "1.21",
})
const snapshot = relaySnapshotSchema.parse({
  instances: [server],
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
})
const database = relayManagedDatabaseSchema.parse({
  containerId: "database",
  createdAt: "2026-01-01T00:00:00.000Z",
  databaseName: "site",
  engine: "postgres",
  hostname: "site-data",
  id: databaseId,
  image: "postgres:17",
  internalPort: 5432,
  members: [],
  name: "Site data",
  observedState: "running",
  status: "running",
  supportsImportExport: true,
})
const app = relayAppSchema.parse({
  connectedDatabaseIds: [],
  containers: [],
  dataDirectory: "/data/site",
  deployment: null,
  hostname: "site",
  id: appId,
  network: "site",
  observedState: "running",
  savedDatabaseIds: [],
  status: "running",
})

// A tunnel's gateway as its Relay has it, where it is still called a tunnel.
const gateway = (id: string) =>
  tunnelSchema.parse({
    bindings: [],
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
    domains: ["kiln"],
    hostname: "home",
    id,
    name: "Home",
    observedState: "running",
    status: {
      connected: true,
      ipv4Address: null,
      ipv6Address: null,
      message: null,
    },
    subnet: "10.165.55.0/24",
    tailnetId: tunnelId,
  })

// Every change asked of the Relay, as the operation and what it named.
const asked = (operation: string) =>
  relay.rpc.mock.calls
    .filter(([, asked]) => asked === operation)
    .map(([, , payload]) => payload as Record<string, unknown>)

// How a refused change ended, or null if it went through.
const refusal = (run: () => Promise<unknown>) =>
  Effect.promise(() =>
    run().then(
      () => null,
      (cause: unknown) =>
        (cause as { _tag?: string })._tag ??
        (cause instanceof Error ? cause.message : String(cause))
    )
  )

describeMysql("what every instance can be asked to do", () => {
  afterEach(() => relay.rpc.mockReset())

  layer(TestDatabase)((it) => {
    const seed = Effect.gen(function* () {
      yield* resetDatabase
      yield* insertRelay(relayId, { enabled: 1 })
      const directory = yield* InstanceDirectory
      yield* directory.claim("relay", relayId, relayId)
      yield* directory.claim("server", serverId, relayId)
      yield* createManagedDatabaseRecordEffect({
        brickId: "postgres",
        brickSource: "https://bricks.example/postgres.yml",
        createdBy: "owner",
        databaseId,
        databaseName: "site",
        engine: "postgres",
        internalPort: 5432,
        name: "Site data",
        password: "secret",
        relayId,
        username: "site",
      })
      yield* createAppRecordEffect({
        appId,
        createdBy: "owner",
        name: "Site",
        relayId,
      })
      for (const id of [
        "deployer",
        "configurer",
        "database-operator",
        "relay-operator",
      ]) {
        yield* insertUser(id)
      }
      yield* grant("deployer", { id: serverId, type: "instance" }, [
        "instance.deploy",
      ])
      yield* grant("deployer", { id: databaseId, type: "database" }, [
        "instance.deploy",
      ])
      yield* grant("configurer", { id: serverId, type: "instance" }, [
        "instance.configuration.write",
      ])
      yield* grant("database-operator", { id: databaseId, type: "database" }, [
        "instance.power.stop",
      ])
      yield* grant("relay-operator", { id: relayId, type: "relay" }, [
        "instance.power.stop",
      ])
      relay.rpc.mockImplementation(
        async (_relay, operation, payload: { kind?: string }) => {
          if (operation === "relay.snapshot") return snapshot
          if (
            operation === "instance.deploy" ||
            operation === "instance.action" ||
            operation === "instance.rename" ||
            operation === "instance.limits.write"
          ) {
            return payload.kind === "database"
              ? database
              : payload.kind === "app"
                ? app
                : payload.kind === "tunnel"
                  ? gateway((payload as { id: string }).id)
                  : server
          }
          throw new Error(`Unexpected Relay request: ${operation}`)
        }
      )
    })

    const as = (id: string) => ({ user: sessionUser(id) })

    it.effect(
      "answers whoever may only deploy a game server without its startup answers or its Brick's source",
      () =>
        Effect.gen(function* () {
          yield* seed

          const answered = yield* Effect.promise(() =>
            runOperationPromise(
              instanceDeploy,
              { id: serverId },
              as("deployer")
            )
          )

          assert.strictEqual(asked("instance.deploy").length, 1)
          assert.strictEqual(answered.kind, "server")
          const told = JSON.stringify(answered)
          assert.include(told, serverId)
          assert.notInclude(told, secret)
          assert.notInclude(told, "hunter2")
        })
    )

    it.effect("takes the deploy permission, not what configures it", () =>
      Effect.gen(function* () {
        yield* seed

        const refused = yield* refusal(() =>
          runOperationPromise(
            instanceDeploy,
            { id: serverId },
            as("configurer")
          )
        )

        assert.strictEqual(refused, "PermissionDeniedError")
        assert.strictEqual(asked("instance.deploy").length, 0)
      })
    )

    it.effect(
      "restores only selected service limits, checks authority and refuses stale previews",
      () =>
        Effect.gen(function* () {
          yield* seed
          const user = sessionUser("configurer")
          const target = {
            id: appId,
            relayId,
            kind: "app",
            section: "limits",
          } as const
          assert.strictEqual(
            yield* refusal(() => readHistory(user, target)),
            "InstanceNotFoundError"
          )
          yield* grant("configurer", { id: relayId, type: "relay" }, [
            "app.read",
            "instance.limits.write",
          ])
          yield* grant("deployer", { id: relayId, type: "relay" }, ["app.read"])
          const save = (cpuMillis: number, memoryBytes: number) =>
            Effect.promise(() =>
              runOperationPromise(
                instanceLimits,
                {
                  id: appId,
                  serviceLimits: { "web.app": { cpuMillis, memoryBytes } },
                },
                as("configurer")
              )
            )
          const memory = 256 * 1024 ** 2
          yield* save(500, memory)
          yield* save(1000, 2 * memory)
          yield* save(1000, 2 * memory)
          const history = yield* Effect.promise(() => readHistory(user, target))
          assert.deepStrictEqual(
            history.revisions.map((row) => row.version),
            [2, 1]
          )
          const viewer = sessionUser("deployer")
          const redacted = yield* Effect.promise(() =>
            readHistory(viewer, target)
          )
          assert.deepStrictEqual(
            redacted.revisions.map((row) => row.changes),
            history.revisions.map((row) => row.changes)
          )
          for (const row of redacted.revisions) {
            assert.notStrictEqual(row.actor, user.name)
            assert.notStrictEqual(row.source, "web")
          }
          const auditor = sessionUser("database-operator")
          yield* grant(auditor.id, { id: relayId, type: "relay" }, [
            "app.read",
            "relay.audit.read",
          ])
          const audited = yield* Effect.promise(() =>
            readHistory(auditor, target)
          )
          assert.strictEqual(audited.revisions[0]?.actor, user.name)
          assert.strictEqual(audited.revisions[0]?.source, "web")
          const paths = ["web.app/memoryBytes"]
          assert.strictEqual(
            yield* refusal(() => restoreFields(auditor, target, 1, 2, paths)),
            "PermissionDeniedError"
          )
          assert.strictEqual(
            yield* refusal(() => restoreFields(user, target, 0, 1, paths)),
            "InvalidRequestError"
          )
          yield* Effect.promise(() => restoreFields(user, target, 1, 2, paths))
          const updated = yield* loadAppConfigEffect(relayId, appId)
          assert.deepStrictEqual(updated?.config.serviceLimits, {
            "web.app": { cpuMillis: 1000, memoryBytes: memory },
          })
          const current = yield* compareVersions(target, 0)
          assert.strictEqual(current.head, 3)
          assert.deepStrictEqual(
            current.changes.map((c) => c.before),
            [1000, memory]
          )
          const restored = yield* Effect.promise(() =>
            readHistory(user, target)
          )
          assert.strictEqual(restored.revisions[0]?.from, 1)
          assert.strictEqual(restored.revisions[1]?.changes.length, 2)
        })
    )
    it.effect(
      "reconstructs original names and versions across snapshot boundaries",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* grant("configurer", { id: relayId, type: "relay" }, [
            "app.read",
            "app.manage",
          ])
          const target = {
            id: appId,
            relayId,
            kind: "app",
            section: "name",
          } as const
          for (let n = 1; n <= 52; n++) {
            yield* Effect.promise(() =>
              runOperationPromise(
                instanceRename,
                { id: appId, name: "Site " + n },
                as("configurer")
              )
            )
          }
          const original = yield* compareVersions(target, 0, 51)
          assert.deepStrictEqual(original.changes, [
            { path: "name", before: "Site 51", after: "Site" },
          ])
          const previous = yield* compareVersions(target, 50)
          assert.deepStrictEqual(previous.changes, [
            { path: "name", before: "Site 52", after: "Site 50" },
          ])
          yield* Effect.promise(() =>
            restoreFields(sessionUser("configurer"), target, 0, 52, ["name"])
          )
          assert.strictEqual(
            (yield* loadAppConfigEffect(relayId, appId))?.name,
            "Site"
          )
          // An out-of-band change must never be overwritten by a stale
          // restore, or attributed to the next person who edits the name.
          yield* renameAppRecordEffect(relayId, appId, "Outside Hearth")
          const user = sessionUser("configurer")
          assert.strictEqual(
            yield* refusal(() => restoreFields(user, target, 51, 53, ["name"])),
            "InvalidRequestError"
          )
          const history = yield* Effect.promise(() => readHistory(user, target))
          assert.strictEqual(history.revisions[0]?.source, "observed")
          assert.strictEqual(history.revisions[0]?.from, null)
          assert.strictEqual(history.revisions[0]?.version, 54)
          assert.isTrue(history.more)
          const older = yield* Effect.promise(() =>
            readHistory(user, target, history.revisions.at(-1)?.version)
          )
          assert.isFalse(older.more)
          assert.deepStrictEqual(
            [...history.revisions, ...older.revisions].map(
              (row) => row.version
            ),
            Array.from({ length: 54 }, (_, index) => 54 - index)
          )
          assert.strictEqual(
            (yield* loadAppConfigEffect(relayId, appId))?.name,
            "Outside Hearth"
          )
          yield* Effect.promise(() =>
            restoreFields(user, target, 51, 54, ["name"])
          )
          assert.strictEqual(
            (yield* loadAppConfigEffect(relayId, appId))?.name,
            "Site 51"
          )
          yield* Effect.promise(() =>
            restoreFields(user, target, 54, 55, ["name"])
          )
          assert.strictEqual(
            (yield* loadAppConfigEffect(relayId, appId))?.name,
            "Outside Hearth"
          )
        })
    )

    // The directory says what an ID is, so one operation reaches whichever
    // kind it names, and each kind's own permission still decides.
    it.effect("acts on the kind the ID names, as that kind allows", () =>
      Effect.gen(function* () {
        yield* seed
        const stop = (id: string, user: string) =>
          runOperationPromise(instancePower, { action: "stop", id }, as(user))

        // A grant on one database reaches that database alone.
        const stopped = yield* Effect.promise(() =>
          stop(databaseId, "database-operator")
        )
        assert.strictEqual(stopped.kind, "database")
        assert.strictEqual(
          yield* refusal(() => stop(serverId, "database-operator")),
          "PermissionDeniedError"
        )
        assert.strictEqual(
          yield* refusal(() => stop(appId, "database-operator")),
          "PermissionDeniedError"
        )
        assert.deepStrictEqual(asked("instance.action"), [
          { action: "stop", id: databaseId, kind: "database" },
        ])

        // One on the Relay reaches every kind on it.
        relay.rpc.mockClear()
        for (const id of [serverId, databaseId, appId]) {
          yield* Effect.promise(() => stop(id, "relay-operator"))
        }
        assert.deepStrictEqual(asked("instance.action"), [
          { action: "stop", id: serverId, kind: "instance" },
          { action: "stop", id: databaseId, kind: "database" },
          { action: "stop", id: appId, kind: "app" },
        ])
        // Stopping is no permission to kill.
        assert.strictEqual(
          yield* refusal(() =>
            runOperationPromise(
              instancePower,
              { action: "kill", id: appId },
              as("relay-operator")
            )
          ),
          "PermissionDeniedError"
        )
      })
    )

    it.effect(
      "says what a kind doesn't have only to whoever may read the instance",
      () =>
        Effect.gen(function* () {
          yield* seed
          const remove = (id: string, user: string) =>
            runOperationPromise(
              removeInstancePort,
              { id, port: "primary" },
              as(user)
            )

          // A database has no ports of its own. To someone who can't read
          // it, it is not found, as an ID nothing has is.
          assert.strictEqual(
            yield* refusal(() => remove(databaseId, "configurer")),
            "InstanceNotFoundError"
          )
          assert.strictEqual(
            yield* refusal(() => remove("f".repeat(12), "configurer")),
            "InstanceNotFoundError"
          )

          // Whoever may read it is told why.
          yield* grant("configurer", { id: databaseId, type: "database" }, [
            "database.read",
          ])
          assert.strictEqual(
            yield* refusal(() => remove(databaseId, "configurer")),
            "InvalidRequestError"
          )
        })
    )

    it.effect(
      "keeps a game server's startup answers from whoever changes its power, limits or name",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* insertUser("manager")
          yield* grant("manager", { id: serverId, type: "instance" }, [
            "instance.power.restart",
            "instance.limits.write",
            "instance.configuration.write",
          ])
          const answers = yield* Effect.promise(() =>
            Promise.all([
              runOperationPromise(
                instancePower,
                { action: "restart", id: serverId },
                as("manager")
              ),
              runOperationPromise(
                instanceLimits,
                {
                  id: serverId,
                  limits: {
                    cpuMillis: null,
                    diskBytes: 1_073_741_824,
                    memoryBytes: 1_073_741_824,
                  },
                },
                as("manager")
              ),
              runOperationPromise(
                instanceRename,
                { id: serverId, name: "Creative" },
                as("manager")
              ),
            ])
          )
          const told = JSON.stringify(answers)
          assert.include(told, serverId)
          assert.notInclude(told, secret)
          assert.notInclude(told, "hunter2")
        })
    )

    // A page says which instance it shows. Where the directory holds that
    // ID as another kind's, or on another Relay, as when two records share
    // an ID, changing "this one" must not change the other.
    it.effect(
      "changes nothing when the ID is not the instance that was shown",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* insertRelay(otherRelayId, { enabled: 1 })
          const stop = (shown: {
            id: string
            kind: "app" | "database" | "server"
            relayId: string
          }) =>
            runOperationPromise(
              instancePower,
              { action: "stop", ...shown },
              as("relay-operator")
            )

          for (const shown of [
            { id: appId, kind: "database", relayId },
            { id: databaseId, kind: "server", relayId },
            { id: serverId, kind: "server", relayId: otherRelayId },
          ] as const) {
            assert.strictEqual(
              yield* refusal(() => stop(shown)),
              "InstanceNotFoundError"
            )
          }
          assert.deepStrictEqual(asked("instance.action"), [])

          yield* Effect.promise(() =>
            stop({ id: serverId, kind: "server", relayId })
          )
          assert.deepStrictEqual(asked("instance.action"), [
            { action: "stop", id: serverId, kind: "instance" },
          ])
        })
    )

    // A tunnel is on no one Relay: its power acts on each gateway the
    // person may change, and a gateway is asked by its own ID.
    it.effect(
      "acts on a tunnel's gateways as its owner, or as a grant on each one's Relay reaches",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* insertRelay(otherRelayId, { enabled: 1 })
          yield* insertUser("tunnel-owner")
          const directory = yield* InstanceDirectory
          yield* directory.claim("tunnel", tunnelId)
          yield* insertRows("tunnel", {
            created_at: 1,
            id: tunnelId,
            name: "Home",
            owner_id: "tunnel-owner",
            updated_at: 1,
          })
          for (const [id, on] of [
            [gatewayId, relayId],
            [otherGatewayId, otherRelayId],
          ] as const) {
            yield* directory.claim("gateway", id, on)
            yield* insertRows("tunnel_gateway", {
              cleanup_next_attempt_at: 1,
              id,
              observed_at: 1,
              owner_id: "tunnel-owner",
              relay_id: on,
              state: "{}",
              tunnel_id: tunnelId,
              updated_at: 1,
            })
          }
          const stop = (id: string, user: string) =>
            runOperationPromise(instancePower, { action: "stop", id }, as(user))

          // Its owner reaches every gateway.
          const whole = yield* Effect.promise(() =>
            stop(tunnelId, "tunnel-owner")
          )
          assert.deepStrictEqual(whole, {
            kind: "tunnel",
            name: "Home",
            outcomes: [
              { error: null, failure: null, gatewayId, relayId },
              {
                error: null,
                failure: null,
                gatewayId: otherGatewayId,
                relayId: otherRelayId,
              },
            ],
          })

          // A grant on one Relay reaches the gateway there, and through the
          // tunnel only that one.
          relay.rpc.mockClear()
          const part = yield* Effect.promise(() =>
            stop(tunnelId, "relay-operator")
          )
          assert.deepStrictEqual(part, {
            kind: "tunnel",
            name: "Home",
            outcomes: [{ error: null, failure: null, gatewayId, relayId }],
          })
          assert.strictEqual(
            (yield* Effect.promise(() => stop(gatewayId, "relay-operator")))
              .kind,
            "gateway"
          )
          assert.isNotNull(
            yield* refusal(() => stop(otherGatewayId, "relay-operator"))
          )
          assert.deepStrictEqual(asked("instance.action"), [
            { action: "stop", id: gatewayId, kind: "tunnel" },
            { action: "stop", id: gatewayId, kind: "tunnel" },
          ])
          // Someone who reaches none of it is told it isn't there.
          assert.strictEqual(
            yield* refusal(() => stop(tunnelId, "deployer")),
            "ResourceNotFoundError"
          )
          // Its ID outlives it: once deleted it is no tunnel to change,
          // even for its owner, rather than one with no gateways.
          const sql = yield* SqlClient.SqlClient
          yield* sql`DELETE FROM ${sql(databaseTableName("tunnel_gateway"))}`
          yield* sql`DELETE FROM ${sql(databaseTableName("tunnel"))}`
          assert.strictEqual(
            yield* refusal(() => stop(tunnelId, "tunnel-owner")),
            "ResourceNotFoundError"
          )
        })
    )
  })
})

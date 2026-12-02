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

import { performCliPowerActionEffect } from "@/effect/cli-api"
import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime, runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import { auditActorForSubject } from "@/lib/hearth-audit.server"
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

// What a refused change told whoever asked, or null if it went through.
const refusalMessage = (run: () => Promise<unknown>) =>
  Effect.promise(() =>
    run().then(
      () => null,
      (cause: unknown) =>
        cause instanceof Error ? cause.message : String(cause)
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

    // A deployment is recorded as the person's, and the Relay is told the
    // CLI asked, as for any other change.
    it.effect("deploys again for a CLI credential as the CLI", () =>
      Effect.gen(function* () {
        yield* seed
        const credentialId = randomUUID()

        for (const id of [serverId, databaseId]) {
          yield* Effect.promise(() =>
            runOperationPromise(
              instanceDeploy,
              { id },
              { credentialId, user: sessionUser("deployer") }
            )
          )
        }

        const subjects = relay.rpc.mock.calls
          .filter(([, operation]) => operation === "instance.deploy")
          .map(([, , , , subject]) => auditActorForSubject(subject))
        assert.deepStrictEqual(subjects, [
          { credentialId, kind: "cli", userId: "deployer" },
          { credentialId, kind: "cli", userId: "deployer" },
        ])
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

    it.effect(
      "asks no Relay about an ID that names nothing, or a kind that has no such verb",
      () =>
        Effect.gen(function* () {
          yield* seed
          const directory = yield* InstanceDirectory
          const tunnel = yield* directory.reserve("tunnel")
          const administrator = {
            user: { ...sessionUser("admin"), role: "admin" as const },
          }

          assert.strictEqual(
            yield* refusal(() =>
              runOperationPromise(
                instancePower,
                { action: "stop", id: "f".repeat(12) },
                administrator
              )
            ),
            "InstanceNotFoundError"
          )
          // A tunnel has no limits of its own, and a Relay isn't renamed here.
          assert.match(
            (yield* refusalMessage(() =>
              runOperationPromise(
                instanceLimits,
                { id: tunnel, limits: {} },
                administrator
              )
            )) ?? "",
            /tunnel has no limits/u
          )
          assert.match(
            (yield* refusalMessage(() =>
              runOperationPromise(
                instanceRename,
                { id: relayId, name: "Elsewhere" },
                administrator
              )
            )) ?? "",
            /Relay isn't renamed/u
          )
          assert.deepStrictEqual(
            relay.rpc.mock.calls.map(([, operation]) => operation),
            []
          )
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

    // The CLI names game servers. Its power command must not reach another
    // kind by its ID, nor a server through a Relay it isn't on.
    it.effect(
      "keeps the CLI's power command to the game server it names, and says the CLI asked",
      () =>
        Effect.gen(function* () {
          yield* seed
          const principal = {
            credentialId: "credential",
            mode: "full_access" as const,
            user: { ...sessionUser("admin"), role: "admin" as const },
          }
          const power = (instanceId: string, on: string) =>
            runAppEffect(
              "cli.power",
              performCliPowerActionEffect(principal, {
                action: "stop",
                instanceId,
                relayId: on,
              })
            )

          for (const [id, on] of [
            [appId, relayId],
            [databaseId, relayId],
            [serverId, otherRelayId],
          ] as const) {
            const refused = yield* Effect.promise(() =>
              power(id, on).then(
                () => null,
                (cause: { code?: string }) => cause.code
              )
            )
            assert.strictEqual(refused, "not_found")
          }
          assert.deepStrictEqual(asked("instance.action"), [])

          // A paused Relay is none the CLI can ask, and not one to retry.
          const pausedRelayId = "3".repeat(12)
          const pausedServerId = "b".repeat(12)
          yield* insertRelay(pausedRelayId, { enabled: 0 })
          const directory = yield* InstanceDirectory
          yield* directory.claim("server", pausedServerId, pausedRelayId)
          assert.deepStrictEqual(
            yield* Effect.promise(() =>
              power(pausedServerId, pausedRelayId).then(
                () => null,
                (cause: { code?: string; retryable?: boolean }) => ({
                  code: cause.code,
                  retryable: cause.retryable,
                })
              )
            ),
            { code: "not_found", retryable: false }
          )
          assert.deepStrictEqual(asked("instance.action"), [])

          const stopped = yield* Effect.promise(() => power(serverId, relayId))
          assert.strictEqual(stopped.instance.id, serverId)
          // Its Relay is told the person and the link they asked through.
          assert.deepStrictEqual(
            relay.rpc.mock.calls
              .filter(([, operation]) => operation === "instance.action")
              .map(([, , , , subject]) => subject),
            ["cli/credential/admin"]
          )
          // And Hearth's own record of the change names the link too. It is
          // written off the request's path, so it is waited for.
          const sql = yield* SqlClient.SqlClient
          const audited = yield* sql<{
            actor_credential_id: string | null
            actor_kind: string
          }>`
            SELECT actor_kind, actor_credential_id
              FROM ${sql(databaseTableName("audit_event"))}
             WHERE action = 'instance.power' AND target_id = ${serverId}
          `.pipe(
            Effect.filterOrFail((rows) => rows.length > 0),
            Effect.eventually
          )
          assert.deepStrictEqual(
            audited.map((row) => ({ ...row })),
            [{ actor_credential_id: "credential", actor_kind: "cli" }]
          )
        })
    )
  })
})

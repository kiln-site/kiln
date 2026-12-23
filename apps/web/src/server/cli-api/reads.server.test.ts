import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  relayAppSchema,
  relayInstanceSchema,
  relayInstanceWebRouteStateSchema,
  relayManagedDatabaseSchema,
  relaySnapshotSchema,
  tunnelSchema,
} from "@workspace/contracts"
import { Effect, Option, Stream } from "effect"
import { afterAll, afterEach, vi } from "vite-plus/test"

import { insertAppDeploymentEffect } from "@/effect/app-deployments"
import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { RelayUnavailableError } from "@/effect/errors"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import { deployAppKind } from "@/lib/app-deployments.server"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import {
  finishOperation,
  recordOperation,
  startWaitingOperation,
} from "@/operations/records"
import { handleCliApiRequest } from "@/server/cli-api/serve.server"
import { instancePageEffect } from "@/server/instance-reads.server"
import { watchInstanceStatus } from "@/server/instance-watch.server"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackup,
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const otherRelayId = "2".repeat(12)
const serverId = "a".repeat(12)
const appId = "c".repeat(12)
const databaseId = "d".repeat(12)
const tunnelId = "7".repeat(12)
const gatewayId = "8".repeat(12)
const otherGatewayId = "9".repeat(12)

// What no answer may carry: a game server's startup answers, its Brick's
// credentials, container IDs, host paths and a database's password.
const secrets = [
  "rcon-password-never-shown",
  "hunter2",
  "token-never-shown",
  "container-7f3a",
  "/data/survival",
  "app-container-9c1d",
  "/srv/apps/site",
  "db-container-4e2b",
  "db-password-never-shown",
]

const server = relayInstanceSchema.parse({
  brickSource:
    "https://token-never-shown:hunter2@bricks.example.test/private.yml?key=hunter2",
  connectAddress: "play.example.test:25565",
  containerId: "container-7f3a",
  desiredState: "running",
  directory: "/data/survival",
  hostDirectory: "/data/survival",
  game: "Minecraft",
  id: serverId,
  implementation: "paper",
  javaVersion: "21",
  name: "Survival",
  observedState: "running",
  publicHost: "play.example.test",
  service: "survival",
  status: "running",
  variables: { rcon_password: "rcon-password-never-shown" },
  version: "1.21",
})
const snapshot = relaySnapshotSchema.parse({
  instances: [server],
  relay: {
    id: relayId,
    name: "Relay",
    publicHost: "203.0.113.11",
    sftp: {
      developmentAuthentication: false,
      host: "203.0.113.10",
      hostKeyFingerprint: "SHA256:host-key",
      port: 2022,
    },
    tls: null,
  },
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
const app = relayAppSchema.parse({
  connectedDatabaseIds: [],
  containers: [
    {
      createdAt: null,
      exitCode: null,
      id: "app-container-9c1d",
      image: "site:latest",
      imageId: null,
      imageReference: "site:latest",
      labels: {},
      limits: {},
      mounts: [],
      name: "site-web",
      networks: [],
      ports: [],
      running: true,
      service: "web",
      startedAt: null,
      state: "running",
      status: "Up",
    },
  ],
  dataDirectory: "/srv/apps/site",
  deployment: null,
  hostname: "site",
  id: appId,
  network: "site",
  observedState: "running",
  savedDatabaseIds: [],
  status: "running",
})
let listedApp = app
const database = relayManagedDatabaseSchema.parse({
  containerId: "db-container-4e2b",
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

// The game server's web routes, as its Relay answers them.
const serverRoutes = relayInstanceWebRouteStateSchema.parse({
  compresses: true,
  edgeConnected: true,
  message: "Ready",
  proxyConnected: true,
  requiresRestart: false,
  routes: [
    {
      hostname: "map.example.test",
      id: randomUUID(),
      path: null,
      targetPort: 8123,
    },
  ],
  status: "ready",
})

// The Relay is the only external boundary: one that is connected, pushed
// this snapshot, and answers what Hearth asks of it.
const relay = vi.hoisted(() => ({ rpc: vi.fn() }))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  isRelayUpdating: () => false,
  relayConfirmsPause: () => false,
  relayConnected: () => true,
  relayConnectionFailing: () => false,
  relayConnectionInstances: (id: string) =>
    id === relayId ? snapshot.instances : null,
  relayConnectionNode: (id: string) => (id === relayId ? snapshot.node : null),
  relayConnectionSnapshot: (id: string) => (id === relayId ? snapshot : null),
  relayConnectionState: () => ({ status: "authenticated" }),
  relayReportsPaused: () => false,
  relayRpc: relay.rpc,
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

// A tunnel's gateway as its Relay lists it, where it is still a tunnel.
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

// A Relay's console as the proxy to it streams one: let in, one line, then
// nothing until it is closed. Each subscription's signal says whether it
// was closed.
const consoles = vi.hoisted(() => ({ opened: [] as Array<AbortSignal> }))
vi.mock("@/server/relay-console-proxy", () => ({
  openHearthRelayConsoleStream: (input: { signal: AbortSignal }) => {
    consoles.opened.push(input.signal)
    return (async function* () {
      yield { type: "ready", instanceId: "a".repeat(12), lifecycle: [] }
      yield {
        type: "line",
        line: {
          id: "line-1",
          level: "info",
          text: "Done (3.2s)!",
          timestamp: "2026-01-01T00:00:00.000Z",
        },
      }
      await new Promise((resolve) =>
        input.signal.addEventListener("abort", resolve, { once: true })
      )
    })()
  },
}))

const fileOperations = () =>
  relay.rpc.mock.calls.filter(([, operation]) =>
    String(operation).startsWith("instance.files")
  )

const grant = (
  userId: string,
  scope: { id: string; type: "database" | "instance" | "relay" },
  permissions: ReadonlyArray<AccessPermission>,
  on = relayId
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId: on,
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

// The gateways each Relay lists, once a test adds a tunnel.
const listedGateways: Record<string, ReadonlyArray<string>> = {}
// What the database is connected to, as its Relay answers it.
const databaseMembers: Array<(typeof database.members)[number]> = []

// What the Relay answers for these paths: refusals it words for whoever
// asked, and a failure of its own whose text names its paths.
const fileRefusals: Record<string, RelayUnavailableError> = {
  "missing.txt": RelayUnavailableError.make({
    code: "not_found",
    message: "Nothing is at this path",
    requestId: "relay-request-1",
    retryable: false,
  }),
  "world.bin": RelayUnavailableError.make({
    code: "invalid_input",
    message: "This file is binary and cannot be previewed as text",
    requestId: "relay-request-2",
    retryable: false,
  }),
  "big.bin": RelayUnavailableError.make({
    code: "file_too_large",
    message: "Files larger than 2097152 bytes cannot be edited",
    requestId: "relay-request-9",
    retryable: false,
  }),
  "broken.txt": RelayUnavailableError.make({
    code: "operation_failed",
    message: "EIO: i/o error, open '/srv/kiln/instances/aaaa/broken.txt'",
    requestId: "relay-request-3",
    retryable: false,
  }),
  "busy.txt": RelayUnavailableError.make({
    code: "too_many_requests",
    message: "Too many requests are in flight",
    requestId: "relay-request-4",
    retryable: true,
  }),
}

const verified = { emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)) }

const as = (id: string, role: "admin" | "user" = "user") =>
  ({
    email: `${id}@example.test`,
    emailVerified: true,
    emailVerifiedAt: "2026-01-01T00:00:00.000Z",
    id,
    isDevelopmentBypass: false,
    name: id,
    role,
    status: "enabled",
    twoFactorEnabled: false,
  }) satisfies AuthenticatedUser

const seed = Effect.gen(function* () {
  yield* resetDatabase
  listedApp = app
  for (const id of Object.keys(listedGateways)) delete listedGateways[id]
  databaseMembers.length = 0
  yield* insertRelay(relayId, { enabled: 1, name: "Relay" })
  yield* insertRelay(otherRelayId, { enabled: 1, name: "Other" })
  const directory = yield* InstanceDirectory
  yield* directory.claim("relay", relayId, relayId)
  yield* directory.claim("relay", otherRelayId, otherRelayId)
  yield* directory.claim("server", serverId, relayId)
  yield* insertInstance(relayId, serverId, {
    display_name: "Survival",
    directory_metadata: JSON.stringify({
      brickId: null,
      connectAddress: "play.example.test:25565",
      game: "Minecraft",
      implementation: "paper",
      version: "1.21",
    }),
  })
  yield* createAppRecordEffect({
    appId,
    createdBy: "owner",
    deploys: { sourceType: "image", image: "site:next" },
    name: "Site",
    relayId,
  })
  yield* createManagedDatabaseRecordEffect({
    brickId: "postgres",
    brickSource: "https://bricks.example/postgres.yml",
    createdBy: "owner",
    databaseId,
    databaseName: "site",
    engine: "postgres",
    internalPort: 5432,
    name: "Site data",
    password: "db-password-never-shown",
    relayId,
    username: "site",
  })
  yield* insertUser("admin", { ...verified, role: "admin" })
  for (const id of [
    "outsider",
    "server-reader",
    "backup-reader",
    "tunnel-owner",
    "relay-reader",
  ]) {
    yield* insertUser(id, verified)
  }
  yield* grant("server-reader", { id: serverId, type: "instance" }, [
    "instance.read",
  ])
  const tokens: Record<string, string> = {}
  for (const id of [
    "admin",
    "outsider",
    "server-reader",
    "backup-reader",
    "tunnel-owner",
    "relay-reader",
  ]) {
    tokens[id] = (yield* insertCliCredential(id, { mode: "read_only" })).token
  }
  relay.rpc.mockImplementation(
    async (
      _relay: { id: string },
      operation: string,
      payload: {
        path?: string
        requests?: Array<{ id: string; view: string }>
      }
    ) => {
      if (operation === "relay.snapshot") return snapshot
      if (operation === "relay.capacity.read") {
        const pool = { poolBytes: 1, allocatedBytes: 0, assignableBytes: 1 }
        return {
          memory: pool,
          disk: pool,
          cpu: { cores: 4, limitMillis: 4000, allocatedMillis: 0 },
          instances: [],
        }
      }
      if (operation === "instance.network.routes.read") return serverRoutes
      if (operation === "tunnel.list") {
        return (listedGateways[_relay.id] ?? []).map(gateway)
      }
      if (operation === "app.list" || operation === "database.list") {
        return (payload.requests ?? []).map(({ id, view }) => ({
          id,
          view,
          observedState:
            operation === "app.list"
              ? listedApp.observedState
              : database.observedState,
          ...(operation === "app.list"
            ? { app: listedApp }
            : { database: { ...database, members: databaseMembers } }),
        }))
      }
      if (operation === "instance.files.read") {
        const refusal = fileRefusals[payload.path ?? ""]
        if (refusal) throw refusal
        return {
          content: "motd=Survival",
          decodedSize: 13,
          encoding: "utf8",
          instanceId: serverId,
          modifiedAt: "2026-01-01T00:00:00.000Z",
          path: "server.properties",
          readOnly: false,
          size: 13,
        }
      }
      throw new Error(`Unexpected Relay request: ${operation}`)
    }
  )
  return tokens
})

const ids = (body: Record<string, unknown> | null) =>
  ((body?.instances ?? []) as Array<{ id: string }>).map(({ id }) => id)

describeMysql("what the CLI API lets a caller read", () => {
  afterEach(() => relay.rpc.mockReset())

  layer(TestDatabase)((it) => {
    it.effect(
      "keeps the advertised host and web DNS target visible after changing Hearth's connection",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const { token } = yield* insertCliCredential("admin")
          const moved = yield* askCliApi(`/relays/${relayId}`, {
            method: "PATCH",
            body: { hostname: "203.0.113.12" },
            token,
          })
          assert.strictEqual(moved.status, 200, moved.text)

          const info = (id: string) =>
            askCliApi(`/relays/${id}`, { token: tokens.admin })
          const shown = yield* info(relayId)
          assert.strictEqual(shown.status, 200, shown.text)
          assert.containsSubset(shown.body, {
            address: { hostname: "203.0.113.12" },
            advertisedHost: "203.0.113.10",
            webDnsTarget: { host: "203.0.113.11", source: "relay" },
          })
          assert.notInclude(shown.text, "SHA256:host-key")

          const report = snapshot.relay
          delete snapshot.relay
          const fallback = yield* info(relayId).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                snapshot.relay = report
              })
            )
          )
          assert.strictEqual(fallback.body?.advertisedHost, null)
          assert.deepStrictEqual(fallback.body?.webDnsTarget, {
            host: "play.example.test",
            source: "instance",
          })

          const other = yield* info(otherRelayId)
          assert.strictEqual(other.status, 200, other.text)
          assert.strictEqual(other.body?.advertisedHost, null)
          assert.deepStrictEqual(other.body?.webDnsTarget, {
            host: `${otherRelayId}.relay.test`,
            source: "connection",
          })
        })
    )

    it.effect(
      "lists and shows each caller only the instances they may read",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed

          const all = yield* askCliApi("/instances", { token: tokens.admin })
          assert.strictEqual(all.status, 200)
          assert.sameMembers(ids(all.body), [serverId, appId, databaseId])

          const reader = yield* askCliApi("/instances", {
            token: tokens["server-reader"],
          })
          assert.deepStrictEqual(ids(reader.body), [serverId])
          const outsider = yield* askCliApi("/instances", {
            token: tokens.outsider,
          })
          assert.deepStrictEqual(ids(outsider.body), [])

          // One out of reach answers just as one that doesn't exist.
          const unknown = yield* askCliApi(`/instances/${"e".repeat(12)}`, {
            token: tokens.outsider,
          })
          for (const [token, id] of [
            [tokens.outsider, serverId],
            [tokens["server-reader"], appId],
            [tokens["server-reader"], databaseId],
          ] as const) {
            const hidden = yield* askCliApi(`/instances/${id}`, { token })
            assert.strictEqual(hidden.status, 404)
            assert.deepStrictEqual(
              { ...hidden.body, requestId: null },
              { ...unknown.body, requestId: null }
            )
          }
          const shown = yield* askCliApi(`/instances/${serverId}`, {
            token: tokens["server-reader"],
          })
          assert.strictEqual(shown.status, 200)
          assert.strictEqual(shown.body?.kind, "server")
        })
    )

    it.effect(
      "opens an instance's page from its ID only for whoever may read it",
      () =>
        Effect.gen(function* () {
          yield* seed
          const page = instancePageEffect

          const admin = as("admin", "admin")
          assert.strictEqual(
            yield* page(admin, serverId),
            `/server/${serverId}`
          )
          assert.strictEqual(yield* page(admin, appId), `/app/${appId}`)
          assert.strictEqual(
            yield* page(admin, databaseId),
            `/db/${databaseId}`
          )
          assert.strictEqual(yield* page(admin, relayId), `/relay/${relayId}`)

          // A guessed URL tells no one what an ID they can't see names.
          const reader = as("server-reader")
          assert.strictEqual(
            yield* page(reader, serverId),
            `/server/${serverId}`
          )
          for (const id of [appId, databaseId, "e".repeat(12)]) {
            assert.isNull(yield* page(reader, id), id)
          }
          const outsider = as("outsider")
          for (const id of [serverId, appId, databaseId, relayId]) {
            assert.isNull(yield* page(outsider, id), id)
          }
        })
    )

    it.effect(
      "follows a replacement instead of ending a wait on the last failed deployment",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          yield* grant("relay-reader", { id: relayId, type: "relay" }, [
            "app.read",
          ])
          listedApp = relayAppSchema.parse({
            ...app,
            containers: [],
            observedState: "failed",
            status: "Deployment failed",
            deployment: {
              id: randomUUID(),
              state: "failed",
              sourceType: "image",
              startedAt: "2026-01-01T00:00:00.000Z",
              finishedAt: "2026-01-01T00:01:00.000Z",
              error: "Build failed",
            },
          })
          const watch = watchInstanceStatus(as("relay-reader"), {
            kind: "app",
            id: appId,
            relayId,
          }).pipe(Effect.flatMap(Stream.runHead), Effect.map(Option.getOrThrow))
          const info = askCliApi(`/instances/${appId}?details=skip`, {
            token: tokens["relay-reader"],
          })
          // Another App deploying doesn't hide a genuine failure.
          const deploy = (id: string) =>
            recordOperation({
              kind: deployAppKind,
              version: 1,
              input: {
                appId: id,
                relayId,
                requestedBy: "admin",
                trigger: "manual",
              },
              state: "waiting",
            })
          yield* deploy("e".repeat(12))
          const previous = yield* watch
          assert.strictEqual(previous.state, "failed")
          assert.strictEqual(previous.deployment?.state, "failed")

          const replacement = yield* deploy(appId)
          const queued = yield* watch
          assert.strictEqual(queued.state, "starting")
          assert.isNull(queued.deployment)
          assert.deepStrictEqual((yield* info).body?.pendingDeployment, {
            queued: true,
            started: false,
          })

          yield* startWaitingOperation(replacement.id)
          assert.strictEqual((yield* watch).state, "starting")
          assert.strictEqual((yield* info).body?.state, "starting")

          // Even running containers can't end the wait before handover.
          listedApp = app
          assert.strictEqual((yield* watch).state, "starting")
          yield* finishOperation(replacement.id, "succeeded")
          assert.strictEqual((yield* watch).state, "running")
          assert.isNull((yield* info).body?.pendingDeployment)
        })
    )

    it.effect(
      "shows the first deployment Hearth is running before its Relay reports one",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          listedApp = {
            ...app,
            containers: [],
            observedState: "stopped",
            status: "Not deployed",
          }
          yield* insertRows("deployment", {
            id: randomUUID(),
            instance_kind: "app",
            instance_id: appId,
            relay_id: relayId,
            source_type: "image",
            trigger: "manual",
            status: "running",
            started_at: Date.UTC(2026, 0, 1),
          })
          const info = yield* askCliApi(`/instances/${appId}?details=skip`, {
            token: tokens.admin,
          })
          assert.strictEqual(info.status, 200, info.text)
          assert.strictEqual(info.body?.state, "starting")
          assert.deepStrictEqual(info.body?.pendingDeployment, {
            queued: false,
            started: true,
          })
        })
    )

    it.effect(
      "shows an instance's domains only to whoever may read its network",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed

          const admin = yield* askCliApi(`/instances/${serverId}`, {
            token: tokens.admin,
          })
          assert.strictEqual(admin.status, 200, admin.text)
          const domains = admin.body?.domains as Array<{ hostname: string }>
          assert.deepStrictEqual(
            domains.map(({ hostname }) => hostname),
            ["map.example.test"]
          )

          // One who may not read its network still sees the rest.
          const reader = yield* askCliApi(`/instances/${serverId}`, {
            token: tokens["server-reader"],
          })
          assert.strictEqual(reader.status, 200, reader.text)
          assert.strictEqual(reader.body?.domains, null)
          assert.notInclude(reader.text, "map.example.test")
        })
    )

    it.effect(
      "keeps the deployed build distinct from a failed replacement and the next configuration",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          yield* grant("relay-reader", { id: relayId, type: "relay" }, [
            "app.read",
          ])
          const token = tokens["relay-reader"]
          const commitSha = "a".repeat(40)
          const attempted = "b".repeat(40)
          const imageId = `sha256:${"c".repeat(64)}`
          const relayDeploymentId = "20261212093000"
          const image = `kiln-app-${appId}:${relayDeploymentId}`
          const startedAt = "2026-12-12T09:30:00.000Z"
          yield* insertAppDeploymentEffect({
            appId,
            relayId,
            relayDeploymentId,
            startedAt,
            commitSha,
            id: randomUUID(),
            status: "succeeded",
            trigger: "manual",
            triggeredBy: null,
            branch: "main",
            repository: "owner/site",
            sourceType: "github",
            commitAuthor: null,
            commitMessage: "token-never-shown",
            error: null,
            finishedAt: "2026-12-12T09:31:00.000Z",
            imageDigest: null,
            rolling: false,
          })
          const container = {
            ...app.containers[0]!,
            service: "app",
            imageReference: image,
            imageId,
            labels: {
              "kiln.app.deployment": relayDeploymentId,
              "kiln.app.commit": commitSha,
              other: "hunter2",
            },
          }
          listedApp = {
            ...app,
            containers: [container],
            deployment: {
              id: "20261212094000",
              commit: attempted,
              state: "failed",
              sourceType: "github",
              error: "token-never-shown",
              rolling: true,
              startedAt: "2026-12-12T09:40:00.000Z",
              finishedAt: "2026-12-12T09:41:00.000Z",
            },
          }
          const path = `/instances/${appId}`
          const info = yield* askCliApi(path, { token })
          const config = yield* askCliApi(`${path}/config`, { token })
          for (const answer of [info, config]) {
            assert.strictEqual(answer.status, 200, answer.text)
            assert.deepStrictEqual(answer.body?.deployed, {
              commitSha,
              images: [
                {
                  service: "app",
                  running: true,
                  image,
                  imageId,
                  imageDigest: null,
                },
              ],
            })
            for (const secret of secrets) assert.notInclude(answer.text, secret)
          }
          assert.include(info.body?.deployment, {
            state: "failed",
            commitSha: attempted,
          })
          assert.strictEqual(config.body?.image, "site:next")

          // A failed deployment can leave a container behind for its logs.
          const replacement = {
            ...container,
            imageReference: "site:replacement",
            labels: { "kiln.app.deployment": "20261212094000" },
          }
          listedApp.containers = [replacement]
          assert.isNull((yield* askCliApi(path, { token })).body?.deployed)

          // Both containers can run while the new one is being checked.
          listedApp.containers = [replacement, container]
          listedApp.deployment = {
            ...listedApp.deployment!,
            state: "running",
            finishedAt: null,
            error: null,
          }
          const rolling = yield* askCliApi(path, { token })
          assert.deepStrictEqual(rolling.body?.deployed, info.body?.deployed)
          assert.strictEqual(
            (yield* askCliApi(`${path}/config`, { token: tokens.outsider }))
              .status,
            404
          )
        })
    )

    it.effect(
      "only reports pinned manifest digests and safe image references",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const imageDigest = `sha256:${"d".repeat(64)}`
          const image = `registry.test:5000/site@${imageDigest}`
          const id = "20261212094000"
          const container = {
            ...app.containers[0]!,
            labels: { "kiln.app.deployment": id },
          }
          listedApp = {
            ...app,
            deployment: {
              id,
              commit: null,
              state: "succeeded",
              sourceType: "compose",
              error: null,
              rolling: false,
              startedAt: "2026-12-12T09:40:00.000Z",
              finishedAt: "2026-12-12T09:41:00.000Z",
            },
            containers: [
              { ...container, imageReference: image },
              {
                ...container,
                service: "worker",
                imageReference: "user:hunter2@registry.test/site",
                imageId: "token-never-shown",
              },
            ],
          }
          const answer = yield* askCliApi(`/instances/${appId}/config`, {
            token: tokens.admin,
          })
          assert.strictEqual(answer.status, 200, answer.text)
          assert.deepStrictEqual(answer.body?.deployed, {
            commitSha: null,
            images: [
              {
                service: "web",
                running: true,
                image,
                imageId: null,
                imageDigest,
              },
              {
                service: "worker",
                running: true,
                image: null,
                imageId: null,
                imageDigest: null,
              },
            ],
          })
          for (const secret of secrets) assert.notInclude(answer.text, secret)
        })
    )

    it.effect("answers no instance's secrets, of any kind", () =>
      Effect.gen(function* () {
        const tokens = yield* seed

        for (const id of [serverId, appId, databaseId]) {
          const answer = yield* askCliApi(`/instances/${id}`, {
            token: tokens.admin,
          })
          assert.strictEqual(answer.status, 200, answer.text)
          for (const secret of secrets) assert.notInclude(answer.text, secret)
        }
        const listed = yield* askCliApi("/instances", { token: tokens.admin })
        for (const secret of secrets) assert.notInclude(listed.text, secret)

        const info = yield* askCliApi(`/instances/${serverId}`, {
          token: tokens.admin,
        })
        assert.strictEqual(
          info.body?.brickSource,
          "https://bricks.example.test/private.yml"
        )

        // A Brick read from the Relay's own disk is named by its ID alone.
        const remote = snapshot.instances[0]!
        snapshot.instances[0] = {
          ...remote,
          brickId: "paper",
          brickSource: "file:///srv/kiln/bricks/paper.yml",
        }
        const local = yield* askCliApi(`/instances/${serverId}`, {
          token: tokens.admin,
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              snapshot.instances[0] = remote
            })
          )
        )
        assert.strictEqual(local.status, 200, local.text)
        assert.strictEqual(local.body?.brickId, "paper")
        assert.strictEqual(local.body?.brickSource, null)
        assert.notInclude(local.text, "/srv/kiln")
      })
    )

    it.effect("refuses file paths that step out of the instance's files", () =>
      Effect.gen(function* () {
        const tokens = yield* seed

        for (const path of [
          "/files?path=../etc",
          "/files/content?path=%2Fetc%2Fpasswd",
          "/files/content?path=world%2F..%2F..%2Fsecret",
          "/files/content?path=..%5Csecret",
        ]) {
          const refused = yield* askCliApi(`/instances/${serverId}${path}`, {
            token: tokens.admin,
          })
          assert.strictEqual(refused.status, 400, path)
          assert.strictEqual(refused.body?._tag, "CliInvalid")
        }
        assert.deepStrictEqual(fileOperations(), [])

        const read = yield* askCliApi(
          `/instances/${serverId}/files/content?path=server.properties`,
          { token: tokens.admin }
        )
        assert.strictEqual(read.status, 200, read.text)
        assert.strictEqual(read.body?.content, "motd=Survival")
        // A caller who may only see the server reads none of its files.
        const denied = yield* askCliApi(
          `/instances/${serverId}/files/content?path=server.properties`,
          { token: tokens["server-reader"] }
        )
        assert.strictEqual(denied.status, 403)
        assert.strictEqual(fileOperations().length, 1)
      })
    )

    it.effect("lists only the Relays and backups the caller may read", () =>
      Effect.gen(function* () {
        const tokens = yield* seed
        yield* grant("backup-reader", { id: serverId, type: "instance" }, [
          "backup.read",
        ])
        for (const [id, on] of [
          ["mine", relayId],
          ["theirs", otherRelayId],
        ] as const) {
          yield* insertBackup(id, {
            relay_id: on,
            target_id: on === relayId ? serverId : "b".repeat(12),
          })
          yield* insertRows("backup_task", {
            id: `${id}-task`,
            backup_id: id,
            task_kind: "create",
            status: "succeeded",
            created_at: Date.UTC(2026, 0, 1),
            updated_at: Date.UTC(2026, 0, 1),
          })
        }

        const backups = (token: string) =>
          askCliApi("/backups", { token }).pipe(
            Effect.map(({ body }) =>
              ((body?.backups ?? []) as Array<{ id: string }>).map(
                ({ id }) => id
              )
            )
          )
        assert.deepStrictEqual(yield* backups(tokens["backup-reader"]), [
          "mine",
        ])
        assert.sameMembers(yield* backups(tokens.admin), ["mine", "theirs"])
        assert.deepStrictEqual(yield* backups(tokens.outsider), [])

        const relays = yield* askCliApi("/relays", { token: tokens.admin })
        assert.sameMembers(
          ((relays.body?.relays ?? []) as Array<{ id: string }>).map(
            ({ id }) => id
          ),
          [relayId, otherRelayId]
        )
        const none = yield* askCliApi("/relays", {
          token: tokens["server-reader"],
        })
        assert.deepStrictEqual(none.body?.relays, [])
        const hidden = yield* askCliApi(`/relays/${relayId}`, {
          token: tokens["server-reader"],
        })
        assert.strictEqual(hidden.status, 404)
      })
    )

    // One place decides who sees a tunnel and its gateways, as the Tunnels
    // page does: its owner whatever their Relays, someone else through a
    // grant on a gateway's Relay, that gateway alone. Every endpoint answers
    // one they may not see just as one that doesn't exist.
    it.effect("shows a tunnel and its gateways as the Tunnels page does", () =>
      Effect.gen(function* () {
        const tokens = yield* seed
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
          listedGateways[on] = [id]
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
        // Everything on the other Relay, nothing on the tunnel's first.
        yield* grant(
          "relay-reader",
          { id: otherRelayId, type: "relay" },
          ["instance.read"],
          otherRelayId
        )
        const listed = (token: string) =>
          askCliApi("/instances?kind=tunnel", { token }).pipe(
            Effect.map(({ body }) =>
              (
                (body?.instances ?? []) as Array<{
                  gateways: Array<{ id: string }>
                  id: string
                }>
              ).map(({ gateways, id }) => [
                id,
                gateways.map((listed) => listed.id).sort(),
              ])
            )
          )
        const unknown = (path: string) =>
          askCliApi(path.replace(/[0-9a-f]{12}/u, "e".repeat(12)), {
            token: tokens.outsider,
          })
        const hidden = (path: string, token: string) =>
          Effect.gen(function* () {
            const answer = yield* askCliApi(path, { token })
            const missing = yield* unknown(path)
            assert.strictEqual(answer.status, 404, path)
            assert.deepStrictEqual(
              { ...answer.body, requestId: null },
              { ...missing.body, requestId: null },
              path
            )
          })

        // Its owner sees it whole, with no grant on either Relay.
        assert.deepStrictEqual(yield* listed(tokens["tunnel-owner"]), [
          [tunnelId, [gatewayId, otherGatewayId]],
        ])
        for (const id of [tunnelId, gatewayId, otherGatewayId]) {
          const shown = yield* askCliApi(`/instances/${id}`, {
            token: tokens["tunnel-owner"],
          })
          assert.strictEqual(shown.status, 200, shown.text)
        }
        // A grant on one gateway's Relay shows that gateway alone.
        assert.deepStrictEqual(yield* listed(tokens["relay-reader"]), [
          [tunnelId, [otherGatewayId]],
        ])
        for (const id of [tunnelId, otherGatewayId]) {
          const shown = yield* askCliApi(`/instances/${id}`, {
            token: tokens["relay-reader"],
          })
          assert.strictEqual(shown.status, 200, shown.text)
        }
        yield* hidden(`/instances/${gatewayId}`, tokens["relay-reader"])
        yield* hidden(`/instances/${gatewayId}/logs`, tokens["relay-reader"])
        // Someone with neither sees none of it, on any endpoint.
        assert.deepStrictEqual(yield* listed(tokens.outsider), [])
        for (const id of [tunnelId, gatewayId, otherGatewayId]) {
          yield* hidden(`/instances/${id}`, tokens.outsider)
          yield* hidden(`/instances/${id}/logs`, tokens.outsider)
          yield* hidden(`/instances/${id}/files`, tokens.outsider)
        }
        // Whoever sees it is told what it lacks.
        const lacks = yield* askCliApi(`/instances/${tunnelId}/logs`, {
          token: tokens["tunnel-owner"],
        })
        assert.strictEqual(lacks.status, 400)
        assert.strictEqual(lacks.body?._tag, "CliInvalid")
      })
    )

    // A Relay's words reach the CLI only for the refusals it words for
    // whoever asked, typed by what they are; its own failure is the Relay's,
    // without its text, findable by the Relay's request ID.
    it.effect(
      "passes on a Relay's refusals, and none of its failures' text",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          const read = (path: string) =>
            askCliApi(`/instances/${serverId}/files/content?path=${path}`, {
              token: tokens.admin,
            })

          const missing = yield* read("missing.txt")
          assert.strictEqual(missing.status, 404)
          assert.include(missing.body, {
            _tag: "CliNotFound",
            message: "Nothing is at this path",
            retryable: false,
          })
          const invalid = yield* read("world.bin")
          assert.strictEqual(invalid.status, 400)
          assert.include(invalid.body, {
            _tag: "CliInvalid",
            message: "This file is binary and cannot be previewed as text",
          })
          const big = yield* read("big.bin")
          assert.strictEqual(big.status, 400)
          assert.include(big.body, { _tag: "CliInvalid", reason: "too_large" })
          const busy = yield* read("busy.txt")
          assert.strictEqual(busy.status, 409)
          assert.include(busy.body, { _tag: "CliConflict", retryable: true })

          const broken = yield* read("broken.txt")
          assert.strictEqual(broken.status, 503)
          assert.include(broken.body, {
            _tag: "CliRelayUnavailable",
            detail: "Relay request relay-request-3",
            message: "The Relay could not complete the request.",
            reason: "relay_failed",
          })
          assert.notInclude(broken.text, "/srv/kiln")
          assert.notInclude(broken.text, "EIO")
        })
    )

    // As its Network page lists them: every member the caller may read,
    // whether or not Hearth's directory has it yet, and only to someone
    // who may read the database's network.
    it.effect(
      "lists a database's connections to whoever may read its network",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          // A game server whose Relay hasn't filled in its directory row
          // yet, and one with no name at all.
          const creativeId = "b".repeat(12)
          const unnamedId = "5".repeat(12)
          const directory = yield* InstanceDirectory
          for (const id of [creativeId, unnamedId])
            yield* directory.claim("server", id, relayId)
          yield* insertInstance(relayId, creativeId, {
            display_name: "Creative",
          })
          yield* insertInstance(relayId, unnamedId)
          const member = (
            id: string,
            kind: "app" | "instance",
            attached: boolean
          ) => ({
            attached,
            hostnames: attached ? [`server-${id}`] : [],
            id,
            kind,
            pendingHostnames: attached ? [] : [`server-${id}`],
            saved: true,
          })
          databaseMembers.push(
            member(serverId, "instance", true),
            member(creativeId, "instance", false),
            member(unnamedId, "instance", true),
            member(appId, "app", true)
          )
          for (const id of ["networker", "db-reader"])
            yield* insertUser(id, verified)
          yield* grant("networker", { id: databaseId, type: "database" }, [
            "database.read",
            "database.network.read",
          ])
          for (const id of [serverId, creativeId, unnamedId])
            yield* grant("networker", { id, type: "instance" }, [
              "instance.read",
            ])
          yield* grant("db-reader", { id: databaseId, type: "database" }, [
            "database.read",
          ])
          const token = (id: string) =>
            insertCliCredential(id, { mode: "read_only" }).pipe(
              Effect.map((credential) => credential.token)
            )
          const connections = (as: string, id = databaseId) =>
            askCliApi(`/instances/${id}/connections`, { token: as })

          const seen = yield* connections(yield* token("networker"))
          assert.strictEqual(seen.status, 200, seen.text)
          assert.deepStrictEqual(seen.body, {
            id: databaseId,
            name: "Site data",
            connections: [
              { kind: "server", id: serverId, name: "Survival", joined: true },
              {
                kind: "server",
                id: creativeId,
                name: "Creative",
                joined: false,
              },
              { kind: "server", id: unnamedId, name: unnamedId, joined: true },
            ],
          })
          const all = yield* connections(tokens.admin)
          const listed = (all.body?.connections ?? []) as Array<{ id: string }>
          assert.sameMembers(
            listed.map(({ id }) => id),
            [serverId, creativeId, unnamedId, appId]
          )

          // Reading the database isn't reading its network.
          const refused = yield* connections(yield* token("db-reader"))
          assert.strictEqual(refused.status, 403, refused.text)
          assert.strictEqual(refused.body?._tag, "CliForbidden")
          // And one they can't read at all isn't there.
          const hidden = yield* connections(tokens["server-reader"])
          const unknown = yield* connections(
            tokens["server-reader"],
            "e".repeat(12)
          )
          assert.strictEqual(hidden.status, 404, hidden.text)
          assert.deepStrictEqual(
            { ...hidden.body, requestId: null },
            { ...unknown.body, requestId: null }
          )
        })
    )

    // However a request to follow a log ends, its subscription to the
    // Relay's console is closed: hung up on before it is let in, before its
    // answer is read, or while it waits for the next line.
    it.effect(
      "closes a followed log's subscription however the request ends",
      () =>
        Effect.gen(function* () {
          const tokens = yield* seed
          consoles.opened.length = 0
          const follow = (signal: AbortSignal) =>
            handleCliApiRequest(
              new Request(
                `https://hearth.test/api/cli/v2/instances/${serverId}/logs/stream`,
                { headers: { authorization: `Bearer ${tokens.admin}` }, signal }
              )
            )
          const allClosed = Effect.promise(() =>
            vi.waitFor(() => {
              assert.isTrue(consoles.opened.every((signal) => signal.aborted))
            })
          )

          // Hung up while it is still being authenticated.
          const early = new AbortController()
          void follow(early.signal)
          early.abort()
          yield* allClosed

          // Answered, and hung up on before a byte of it is read.
          const unread = new AbortController()
          const answered = yield* Effect.promise(() => follow(unread.signal))
          assert.strictEqual(answered.status, 200)
          assert.lengthOf(consoles.opened, 1)
          unread.abort()
          yield* allClosed

          // Hung up on while waiting for the line after its first.
          const reading = new AbortController()
          const streamed = yield* Effect.promise(() => follow(reading.signal))
          const reader = streamed.body!.getReader()
          const first = yield* Effect.promise(() => reader.read())
          assert.include(new TextDecoder().decode(first.value), "Done (3.2s)!")
          assert.lengthOf(consoles.opened, 2)
          reading.abort()
          yield* allClosed
        })
    )
  })
})

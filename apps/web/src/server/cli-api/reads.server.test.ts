import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  relayAppSchema,
  relayInstanceSchema,
  relayManagedDatabaseSchema,
  relaySnapshotSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, afterEach, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AccessPermission } from "@/lib/permissions"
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

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const otherRelayId = "2".repeat(12)
const serverId = "a".repeat(12)
const appId = "c".repeat(12)
const databaseId = "d".repeat(12)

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
  service: "survival",
  status: "running",
  variables: { rcon_password: "rcon-password-never-shown" },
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
const app = relayAppSchema.parse({
  connectedDatabaseIds: [],
  containers: [
    {
      createdAt: null,
      exitCode: null,
      id: "app-container-9c1d",
      image: "site:latest",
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

const verified = { emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)) }

const seed = Effect.gen(function* () {
  yield* resetDatabase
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
  for (const id of ["outsider", "server-reader", "backup-reader"]) {
    yield* insertUser(id, verified)
  }
  yield* grant("server-reader", { id: serverId, type: "instance" }, [
    "instance.read",
  ])
  const tokens: Record<string, string> = {}
  for (const id of ["admin", "outsider", "server-reader", "backup-reader"]) {
    tokens[id] = (yield* insertCliCredential(id, { mode: "read_only" })).token
  }
  relay.rpc.mockImplementation(
    async (
      _relay,
      operation: string,
      payload: { requests?: Array<{ id: string; view: string }> }
    ) => {
      if (operation === "relay.snapshot") return snapshot
      if (operation === "tunnel.list") return []
      if (operation === "app.list" || operation === "database.list") {
        return (payload.requests ?? []).map(({ id, view }) => ({
          id,
          view,
          observedState: "running",
          ...(operation === "app.list" ? { app } : { database }),
        }))
      }
      if (operation === "instance.files.read") {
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
  })
})

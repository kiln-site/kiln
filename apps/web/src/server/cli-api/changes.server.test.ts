import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  CliApi,
  CliChanges,
  relayInstanceSchema,
  relaySnapshotSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, afterEach, vi } from "vite-plus/test"

import { saveCustomBrickEffect } from "@/effect/custom-bricks"
import { InstanceDirectory } from "@/effect/instance-ids"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import { databaseTableName } from "@/lib/database-config"
import type { AccessPermission } from "@/lib/permissions"
import { testBrick, testBrickSource } from "@/test/bricks"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackup,
  insertBackupStorage,
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const serverId = "a".repeat(12)
const databaseId = "d".repeat(12)
const backupId = randomUUID()

// A running game server, with its startup answers and limits, as its
// Relay pushed it.
const server = relayInstanceSchema.parse({
  brickSource: testBrickSource,
  connectAddress: "play.example.test:25565",
  containerId: "container",
  desiredState: "running",
  directory: "/data/survival",
  game: "Minecraft",
  id: serverId,
  implementation: "paper",
  javaVersion: "21",
  limits: {
    cpuMillis: 2_000,
    diskBytes: 4 * 1024 ** 3,
    memoryBytes: 2 * 1024 ** 3,
  },
  name: "Survival",
  observedState: "running",
  service: "survival",
  status: "running",
  variables: { motd: "Welcome", rcon_password: "rcon-password-never-shown" },
  version: "1.21",
})
const snapshot = relaySnapshotSchema.parse({
  instances: [server],
  node: {
    arch: "arm64",
    canProvisionInstances: true,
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

// The Relay is the only external boundary: connected, holding the game
// server above, and answering what Hearth asks of it.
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

// What Hearth asked the Relay to change: the payload of each request, and
// who it said asked.
const asked = (operation: string) =>
  relay.rpc.mock.calls
    .filter(([, name]) => name === operation)
    .map(([, , payload, , subject]) => ({
      payload: payload as Record<string, unknown>,
      subject: subject as string | undefined,
    }))

const changes = () =>
  relay.rpc.mock.calls
    .map(([, name]) => String(name))
    .filter(
      (name) =>
        name !== "relay.snapshot" &&
        name !== "brick.recipe" &&
        !name.endsWith(".list")
    )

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

// A Brick of the administrator's own, by an ID no catalog has. Its memory
// limit is one input's answer, as a recipe converted from kiln.brick/v1
// has it.
const brick = {
  ...testBrick,
  metadata: { ...testBrick.metadata, id: "kiln-test-paper" },
  inputs: [
    {
      key: "memory",
      label: "Memory",
      type: "text" as const,
      optional: true,
      default: "1G",
    },
  ],
  deploy: { ...testBrick.deploy!, memory: "{{ memory }}" },
}

const verified = { emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)) }

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId, { enabled: 1, name: "Relay" })
  const directory = yield* InstanceDirectory
  yield* directory.claim("relay", relayId, relayId)
  yield* directory.claim("server", serverId, relayId)
  yield* insertInstance(relayId, serverId, { display_name: "Survival" })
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
  yield* insertUser("reader", verified)
  yield* grant("reader", { id: serverId, type: "instance" }, [
    "instance.read",
    "backup.read",
  ])
  yield* grant("reader", { id: databaseId, type: "database" }, [
    "database.read",
  ])
  // The Brick the game server runs, saved as the administrator's own.
  yield* saveCustomBrickEffect("admin", brick)
  const admin = yield* insertCliCredential("admin")
  const credentialId = admin.id
  const tokens = {
    admin: admin.token,
    adminReadOnly: (yield* insertCliCredential("admin", { mode: "read_only" }))
      .token,
    reader: (yield* insertCliCredential("reader")).token,
  }
  relay.rpc.mockImplementation(
    async (_relay, operation: string, payload: Record<string, unknown>) => {
      switch (operation) {
        case "relay.snapshot":
          return snapshot
        case "brick.recipe":
          return brick
        case "instance.action":
        case "instance.limits.write":
        case "instance.rename":
        case "instance.startup.write":
          return server
        case "instance.provision.prepare":
        case "instance.provision.claim":
          return relayInstanceSchema.parse({
            ...server,
            id: payload.instanceId ?? payload.id,
            name: "Creative",
            observedState: "stopped",
          })
        case "instance.console.write":
          return { accepted: true, command: payload.command }
        case "instance.files.write":
          return {
            content: payload.content,
            decodedSize: 13,
            encoding: "utf8",
            instanceId: serverId,
            modifiedAt: "2026-01-02T00:00:00.000Z",
            path: "server.properties",
            readOnly: false,
            size: 13,
          }
        case "tunnel.list":
        case "app.list":
        case "database.list":
          return []
      }
      throw new Error(`Unexpected Relay request: ${operation}`)
    }
  )
  return { credentialId, tokens }
})

// Every endpoint that changes something, with what its path names filled
// in.
const changingEndpoints = Object.values(CliApi.groups).flatMap((group) =>
  Object.values(group.endpoints)
    .filter((endpoint) => endpoint.middlewares.has(CliChanges))
    .map((endpoint) => ({
      id: `${group.identifier}.${endpoint.identifier}`,
      method: endpoint.method,
      path: endpoint.path
        .replace("/api/cli/v2", "")
        .replace(":id", serverId)
        .replace(":backupId", backupId),
    }))
)

describeMysql("what the CLI API lets a caller change", () => {
  afterEach(() => relay.rpc.mockReset())

  layer(TestDatabase)((it) => {
    it.effect(
      "refuses a read-only credential every change, before anything is asked",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          assert.isAbove(changingEndpoints.length, 10)
          for (const endpoint of changingEndpoints) {
            const refused = yield* askCliApi(endpoint.path, {
              body: {},
              method: endpoint.method,
              token: tokens.adminReadOnly,
            })
            assert.strictEqual(refused.status, 403, endpoint.id)
            assert.strictEqual(refused.body?._tag, "CliForbidden", endpoint.id)
          }
          assert.deepStrictEqual(changes(), [])
          assert.lengthOf(yield* selectRows("backup_task"), 0)

          // Downloading reads a backup it may read, as v1 let it.
          const download = yield* askCliApi(`/backups/${backupId}/download`, {
            body: {},
            method: "POST",
            token: tokens.adminReadOnly,
          })
          assert.strictEqual(download.status, 404, download.text)
          assert.strictEqual(download.body?._tag, "CliNotFound")
        })
    )

    it.effect(
      "takes each change's own permission, for every kind it names",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          for (const [path, method, body] of [
            [`/instances/${serverId}/power`, "POST", { action: "stop" }],
            [
              `/instances/${serverId}/files/content`,
              "PUT",
              { content: "motd=Hi", path: "server.properties" },
            ],
            [`/instances/${databaseId}/rename`, "POST", { name: "Data" }],
          ] as const) {
            const refused = yield* askCliApi(path, {
              body,
              method,
              token: tokens.reader,
            })
            assert.strictEqual(refused.status, 403, `${path}: ${refused.text}`)
            assert.strictEqual(refused.body?._tag, "CliForbidden")
          }
          assert.deepStrictEqual(changes(), [])

          // A kind without the verb is refused with the operation's words.
          const tunnelId = "7".repeat(12)
          const directory = yield* InstanceDirectory
          yield* directory.claim("tunnel", tunnelId, null)
          const noLimits = yield* askCliApi(`/instances/${tunnelId}/limits`, {
            body: { memoryBytes: null },
            method: "PATCH",
            token: tokens.admin,
          })
          assert.strictEqual(noLimits.status, 400, noLimits.text)
          assert.strictEqual(noLimits.body?._tag, "CliInvalid")
          assert.strictEqual(
            noLimits.body?.message,
            "A tunnel has no limits of its own"
          )
          const console = yield* askCliApi(`/instances/${databaseId}/console`, {
            body: { command: "say hi" },
            method: "POST",
            token: tokens.admin,
          })
          assert.strictEqual(console.status, 400, console.text)
          assert.deepStrictEqual(changes(), [])
        })
    )

    it.effect(
      "asks the Relay as the CLI, and records the change as the CLI's",
      () =>
        Effect.gen(function* () {
          const { credentialId, tokens } = yield* seed
          const stopped = yield* askCliApi(`/instances/${serverId}/power`, {
            body: { action: "stop" },
            method: "POST",
            token: tokens.admin,
          })
          assert.strictEqual(stopped.status, 200, stopped.text)
          assert.deepStrictEqual(stopped.body, {
            kind: "server",
            id: serverId,
            state: "running",
          })
          const sent = yield* askCliApi(`/instances/${serverId}/console`, {
            body: { command: "say hi" },
            method: "POST",
            token: tokens.admin,
          })
          assert.strictEqual(sent.status, 200, sent.text)
          const subject = `cli/${credentialId}/admin`
          assert.deepStrictEqual(
            [
              ...asked("instance.action"),
              ...asked("instance.console.write"),
            ].map((request) => request.subject),
            [subject, subject]
          )
          // Hearth's own record is written off the request's path.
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
            [{ actor_credential_id: credentialId, actor_kind: "cli" }]
          )
        })
    )

    it.effect(
      "changes only the limits a request names, and null is no limit",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const limits = (body: Record<string, unknown>) =>
            askCliApi(`/instances/${serverId}/limits`, {
              body,
              method: "PATCH",
              token: tokens.admin,
            })
          assert.strictEqual((yield* limits({ memoryBytes: null })).status, 200)
          assert.strictEqual((yield* limits({})).status, 200)
          assert.strictEqual(
            (yield* limits({ cpuMillis: 500, diskBytes: 8 * 1024 ** 3 }))
              .status,
            200
          )
          assert.deepStrictEqual(
            asked("instance.limits.write").map(({ payload }) => payload.limits),
            [
              {
                cpuMillis: 2_000,
                diskBytes: 4 * 1024 ** 3,
                memoryBytes: null,
              },
              server.limits,
              {
                cpuMillis: 500,
                diskBytes: 8 * 1024 ** 3,
                memoryBytes: 2 * 1024 ** 3,
              },
            ]
          )
        })
    )

    it.effect(
      "merges the startup variables a request gives into the server's",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const changed = yield* askCliApi(`/instances/${serverId}/startup`, {
            body: { start: false, variables: { motd: "Hello" } },
            method: "PATCH",
            token: tokens.admin,
          })
          assert.strictEqual(changed.status, 200, changed.text)
          assert.notInclude(changed.text, "rcon-password-never-shown")
          const [write] = asked("instance.startup.write")
          assert.deepStrictEqual(write?.payload.variables, {
            motd: "Hello",
            rcon_password: "rcon-password-never-shown",
          })
          // Limits are their own endpoint's, never sent with startup.
          assert.isUndefined(write?.payload.limits)
          assert.isUndefined(write?.payload.diskLimitBytes)
        })
    )

    it.effect(
      "takes permission to change limits for a startup answer that sets one",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          yield* insertUser("configurer", verified)
          yield* grant("configurer", { id: serverId, type: "instance" }, [
            "instance.read",
            "instance.configuration.read",
            "instance.configuration.write",
            "instance.power.restart",
          ])
          const { token } = yield* insertCliCredential("configurer")
          const refused = yield* askCliApi(`/instances/${serverId}/startup`, {
            body: { variables: { memory: "4G" } },
            method: "PATCH",
            token,
          })
          assert.strictEqual(refused.status, 403, refused.text)
          assert.deepStrictEqual(asked("instance.startup.write"), [])
          // The administrator may.
          const changed = yield* askCliApi(`/instances/${serverId}/startup`, {
            body: { variables: { memory: "4G" } },
            method: "PATCH",
            token: tokens.admin,
          })
          assert.strictEqual(changed.status, 200, changed.text)
        })
    )

    it.effect(
      "takes permission to download for a backup to a personal bucket",
      () =>
        Effect.gen(function* () {
          yield* seed
          const storageId = "e".repeat(12)
          yield* insertUser("backer", verified)
          yield* insertBackupStorage(storageId, { owner_user_id: "backer" })
          yield* grant("backer", { id: serverId, type: "instance" }, [
            "instance.read",
            "backup.create",
          ])
          const { token } = yield* insertCliCredential("backer")
          const backUp = askCliApi("/backups", {
            body: { storageId, targetId: serverId },
            method: "POST",
            token,
          })
          const refused = yield* backUp
          assert.strictEqual(refused.status, 403, refused.text)
          assert.lengthOf(yield* selectRows("backup"), 0)

          yield* grant("backer", { id: relayId, type: "relay" }, [
            "backup.download",
          ])
          const started = yield* backUp
          assert.strictEqual(started.status, 200, started.text)
          assert.deepStrictEqual(
            (yield* selectRows<{ id: string; name: string }>("backup")).map(
              ({ id, name }) => ({ id, name })
            ),
            [{ id: started.body?.backupId as string, name: "CLI backup" }]
          )
        })
    )

    it.effect("creates one game server however often a request is sent", () =>
      Effect.gen(function* () {
        const { tokens } = yield* seed
        const request = {
          brick: "kiln-test-paper",
          idempotencyKey: randomUUID(),
          name: "Creative",
          relayId,
          start: false,
        }
        const create = askCliApi("/servers", {
          body: request,
          method: "POST",
          token: tokens.admin,
        })
        const first = yield* create
        assert.strictEqual(first.status, 200, first.text)
        const again = yield* create
        assert.strictEqual(again.status, 200, again.text)
        assert.strictEqual(again.body?.id, first.body?.id)
        assert.notStrictEqual(first.body?.id, serverId)
        const prepared = asked("instance.provision.prepare")
        assert.sameMembers(
          [...new Set(prepared.map(({ payload }) => payload.instanceId))],
          [first.body?.id]
        )
        assert.strictEqual(prepared[0]?.payload.recipe, testBrickSource)
      })
    )

    it.effect("refuses a backup deletion or restore that would lose data", () =>
      Effect.gen(function* () {
        const { tokens } = yield* seed
        yield* insertBackup(backupId, {
          relay_id: relayId,
          target_id: serverId,
        })
        yield* insertRows("backup_task", {
          id: randomUUID(),
          backup_id: backupId,
          task_kind: "create",
          status: "succeeded",
          created_at: Date.UTC(2026, 0, 1),
          updated_at: Date.UTC(2026, 0, 1),
        })

        // Its ID, typed again, confirms it; anything else deletes nothing.
        const misconfirmed = yield* askCliApi(`/backups/${backupId}`, {
          body: { confirmation: serverId },
          method: "DELETE",
          token: tokens.admin,
        })
        assert.strictEqual(misconfirmed.status, 403, misconfirmed.text)
        // Restoring replaces a game server's files, so it must be stopped.
        const restore = yield* askCliApi(`/backups/${backupId}/restore`, {
          body: { safetyBackup: false },
          method: "POST",
          token: tokens.admin,
        })
        assert.strictEqual(restore.status, 409, restore.text)
        assert.strictEqual(restore.body?._tag, "CliConflict")
        assert.strictEqual(
          restore.body?.message,
          "Stop the server before restoring a backup"
        )
        assert.lengthOf(yield* selectRows("backup_task"), 1)
        assert.deepStrictEqual(
          (yield* selectRows<{ status: string }>("backup")).map(
            ({ status }) => status
          ),
          ["available"]
        )
      })
    )

    it.effect(
      "refuses a file from anywhere but a plain HTTPS address, or outside the instance",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          for (const body of [
            { path: "plugins/a.jar", url: "http://example.test/a.jar" },
            {
              path: "plugins/a.jar",
              url: "https://user:secret@example.test/a.jar",
            },
            { path: "../a.jar", url: "https://example.test/a.jar" },
            { path: "/etc/a.jar", url: "https://example.test/a.jar" },
          ]) {
            const refused = yield* askCliApi(
              `/instances/${serverId}/files/upload-url`,
              { body, method: "POST", token: tokens.admin }
            )
            assert.strictEqual(refused.status, 400, JSON.stringify(body))
            assert.strictEqual(refused.body?._tag, "CliInvalid")
          }
          assert.deepStrictEqual(changes(), [])
        })
    )
  })
})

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
import { RelayUnavailableError } from "@/effect/errors"
import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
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
// servers it has (the one above to start with), and answering what Hearth
// asks of it as a Relay would, from and into what it holds.
const relay = vi.hoisted(() => ({
  rpc: vi.fn(),
  servers: new Map<string, Record<string, unknown>>(),
  // Provisioning jobs by their key, as the Relay keeps them.
  jobs: new Map<
    string,
    { claimed: boolean; instanceId: string; name: unknown }
  >(),
  // What the database is connected to, as its Relay keeps it.
  members: new Map<string, { id: string; kind: string }>(),
}))
const pushed = () => ({
  ...snapshot,
  instances: [...relay.servers.values()].map((instance) =>
    relayInstanceSchema.parse(instance)
  ),
})
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  isRelayUpdating: () => false,
  relayConfirmsPause: () => false,
  relayConnected: () => true,
  relayConnectionFailing: () => false,
  relayConnectionInstances: (id: string) =>
    id === relayId ? pushed().instances : null,
  relayConnectionNode: (id: string) => (id === relayId ? snapshot.node : null),
  relayConnectionSnapshot: (id: string) => (id === relayId ? pushed() : null),
  relayConnectionState: () => ({ status: "authenticated" }),
  relayReportsPaused: () => false,
  relayRpc: relay.rpc,
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
// Kiln's own catalog is fetched; its database Bricks are the ones a
// database is created from. This one, as the repository has it.
vi.mock("@/server/brick-catalogs.server", async (importOriginal) => {
  const { readFileSync } = await import("node:fs")
  const { parse } = await import("yaml")
  const { brickSchema } = await import("@workspace/contracts")
  return {
    ...(await importOriginal<
      typeof import("@/server/brick-catalogs.server")
    >()),
    defaultBrickCatalog: async () => ({
      bricks: [
        brickSchema.parse({
          ...parse(
            readFileSync(
              new URL(
                "../../../../bricks/bricks/postgres.yml",
                import.meta.url
              ),
              "utf8"
            )
          ),
          source: "https://bricks.example/postgres.yml",
        }),
      ],
    }),
  }
})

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
  relay.servers.clear()
  relay.servers.set(serverId, { ...server })
  relay.jobs.clear()
  relay.members.clear()
  relay.rpc.mockImplementation(
    async (_relay, operation: string, payload: Record<string, unknown>) => {
      // Changes take their turn, as a Relay's do.
      await new Promise((resolve) => setTimeout(resolve, 5))
      const held = (id: unknown) => {
        const instance = relay.servers.get(String(id))
        if (!instance) throw new Error(`No game server ${String(id)}`)
        return instance
      }
      switch (operation) {
        case "relay.snapshot":
          return pushed()
        case "brick.recipe":
          return brick
        case "instance.action":
          return held(payload.id)
        case "instance.rename":
          return Object.assign(held(payload.instanceId), {
            name: payload.name,
          })
        // Saved for its next start, as a Relay keeps them.
        case "instance.limits.write":
          return Object.assign(held(payload.id), {
            pendingLimits: payload.limits,
          })
        case "instance.startup.write":
          return Object.assign(held(payload.instanceId), {
            variables: payload.variables,
          })
        // A key is one request's: the same request prepares the same
        // server, and another is refused, its job left as it is.
        case "instance.provision.prepare": {
          const key = String(payload.idempotencyKey)
          const id = String(payload.instanceId)
          const known = relay.jobs.get(key)
          if (
            known !== undefined &&
            (known.instanceId !== id || known.name !== payload.name)
          ) {
            throw RelayUnavailableError.make({
              code: "state_conflict",
              message:
                "Another request to create this instance, with different settings, is already under way",
              retryable: false,
            })
          }
          if (!known) {
            relay.jobs.set(key, {
              claimed: false,
              instanceId: id,
              name: payload.name,
            })
          }
          const created = relay.servers.get(id) ?? {
            ...server,
            id,
            name: payload.name,
            observedState: "stopped",
          }
          relay.servers.set(id, created)
          return created
        }
        case "instance.provision.claim": {
          const id = payload.instanceId ?? payload.id
          for (const job of relay.jobs.values()) {
            if (job.instanceId === id) job.claimed = true
          }
          return held(id)
        }
        // A job not yet claimed is withdrawn, with its placeholder.
        case "instance.provision.cancel": {
          const id = String(payload.instanceId)
          for (const [key, job] of relay.jobs) {
            if (job.instanceId === id && !job.claimed) {
              relay.jobs.delete(key)
              relay.servers.delete(id)
              return { cancelled: true, instanceId: id }
            }
          }
          return { cancelled: false, instanceId: id }
        }
        // An App or a database is made in the background, from a job its
        // Relay holds until Hearth claims it.
        case "app.provision.prepare":
          return {
            connectedDatabaseIds: [],
            containers: [],
            dataDirectory: `/srv/kiln/apps/${String(payload.id)}`,
            deployment: null,
            hostname: `app-${String(payload.id)}`,
            id: payload.id,
            network: `kiln-app-${String(payload.id)}`,
            observedState: "provisioning",
            savedDatabaseIds: [],
            status: "Waiting for Hearth",
          }
        case "database.provision.prepare":
          return {
            containerId: null,
            createdAt: "2026-01-02T00:00:00.000Z",
            databaseName: payload.databaseName,
            engine: "postgres",
            hostname: `database-${String(payload.id)}`,
            id: payload.id,
            image: "postgres:17",
            internalPort: 5432,
            members: [],
            name: payload.name,
            observedState: "provisioning",
            status: "Waiting for Hearth",
            supportsImportExport: true,
          }
        case "app.provision.claim":
        case "database.provision.claim":
          return {}
        case "instance.console.write":
          return { accepted: true, command: payload.command }
        case "instance.files.write":
          return {
            content: payload.content,
            decodedSize: 13,
            encoding: "utf8",
            instanceId: serverId,
            modifiedAt: "2026-01-02T00:00:00.000Z",
            path: payload.path,
            readOnly: false,
            size: 13,
          }
        case "instance.files.upload-url":
          return {
            modifiedAt: "2026-01-02T00:00:00.000Z",
            path: payload.path,
            sha256: "a".repeat(64),
            size: 4,
          }
        // A public port is reserved until it's saved; a save keeps each
        // port's public port unless it brings a new one, and makes the
        // container again.
        case "instance.network.ports.reserve":
          return {
            expiresAt: "2026-01-02T00:00:00.000Z",
            externalPort: payload.externalPort ?? 30_000,
            id: "f".repeat(32),
            protocol: payload.protocol,
          }
        case "instance.network.ports.release":
          return { released: true }
        case "instance.network.ports.write": {
          const instance = held(payload.instanceId)
          const before = (instance.ports ?? []) as Array<{
            externalPort: number
            id: string
          }>
          return {
            changed: true,
            instance: Object.assign(instance, {
              ports: (payload.ports as Array<Record<string, unknown>>).map(
                ({ leaseId: _leaseId, ...port }, index) => ({
                  ...port,
                  externalPort:
                    port.externalPort ??
                    before.find(({ id }) => id === port.id)?.externalPort,
                  id: port.id ?? index.toString(16).padStart(8, "0"),
                  kind: port.id === "primary" ? "primary" : "custom",
                })
              ),
            }),
            recreated: true,
          }
        }
        // A connection joins at once: the game server runs.
        case "database.network.write": {
          const member = payload.member as { id: string; kind: string }
          if (payload.connected) relay.members.set(member.id, member)
          else relay.members.delete(member.id)
          return connectedDatabase()
        }
        // Only the database's own detail, which its connections are read
        // from.
        case "database.list":
          return (payload.requests as Array<{ id: string; view: string }>)
            .filter(({ id, view }) => id === databaseId && view === "detail")
            .map(({ id, view }) => ({
              id,
              view,
              observedState: "running",
              database: connectedDatabase(),
            }))
        case "tunnel.list":
        case "app.list":
          return []
      }
      throw new Error(`Unexpected Relay request: ${operation}`)
    }
  )
  return { credentialId, tokens }
})

// The database as its Relay answers, with what it is connected to.
const connectedDatabase = () => ({
  containerId: "container",
  createdAt: "2026-01-02T00:00:00.000Z",
  databaseName: "site",
  engine: "postgres",
  hostname: `database-${databaseId}`,
  id: databaseId,
  image: "postgres:17",
  internalPort: 5432,
  members: [...relay.members.values()].map((member) => ({
    ...member,
    attached: true,
    hostnames: [`server-${member.id}`],
    pendingHostnames: [],
    saved: true,
  })),
  name: "Site data",
  observedState: "running",
  status: "Ready",
  supportsImportExport: true,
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
        .replace(":memberId", serverId)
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

          // Downloading reaches only a backup reading it would.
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
          yield* insertRows("tunnel", {
            created_at: 1,
            id: tunnelId,
            name: "Home",
            owner_id: "admin",
            updated_at: 1,
          })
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
          // A database has no files to write to or download into.
          for (const [path, method, body] of [
            ["files/content", "PUT", { content: "x", path: "data.sql" }],
            [
              "files/upload-url",
              "POST",
              { path: "data.sql", url: "https://example.test/data.sql" },
            ],
          ] as const) {
            const refused = yield* askCliApi(
              `/instances/${databaseId}/${path}`,
              { body, method, token: tokens.admin }
            )
            assert.strictEqual(refused.status, 400, refused.text)
            assert.strictEqual(refused.body?._tag, "CliInvalid")
            assert.strictEqual(
              refused.body?.message,
              "A database has no files to browse; its data is reached through its backups"
            )
          }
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
            name: "Survival",
            state: "running",
            desiredState: "running",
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
      "lets a game server's ports be read and changed only as its network permissions allow",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          relay.servers.set(serverId, {
            ...server,
            managedByRelay: true,
            ports: [
              {
                externalPort: 25_565,
                id: "primary",
                internalPort: 25_565,
                kind: "primary",
                name: "Default Server",
                protocol: "tcp",
              },
              {
                externalPort: 24_454,
                id: "0000abcd",
                internalPort: 24_454,
                kind: "custom",
                name: "Voice chat",
                protocol: "udp",
              },
            ],
          })
          // One who may read the game server, but not its network.
          const hidden = yield* askCliApi(`/instances/${serverId}/ports`, {
            token: tokens.reader,
          })
          assert.strictEqual(hidden.status, 403, hidden.text)
          assert.strictEqual(hidden.body?._tag, "CliForbidden")
          assert.notInclude(hidden.text, "Voice chat")
          assert.notInclude(hidden.text, "24454")

          // One who may change its network, but not choose a public port.
          yield* insertUser("networker", verified)
          yield* grant("networker", { id: serverId, type: "instance" }, [
            "instance.read",
            "instance.network.read",
            "instance.network.write",
          ])
          const networker = yield* insertCliCredential("networker")
          for (const [path, method, body] of [
            [
              `/instances/${serverId}/ports`,
              "POST",
              { externalPort: 30_100, internalPort: 8_100, name: "Map" },
            ],
            [
              `/instances/${serverId}/ports/primary`,
              "PATCH",
              { externalPort: 30_101 },
            ],
          ] as const) {
            const refused = yield* askCliApi(path, {
              body,
              method,
              token: networker.token,
            })
            assert.strictEqual(refused.status, 403, `${path}: ${refused.text}`)
            assert.strictEqual(refused.body?._tag, "CliForbidden")
          }
          assert.deepStrictEqual(changes(), [])

          // A port its Relay picks the public port of is theirs to add, and
          // the Relay is told the CLI asked.
          const added = yield* askCliApi(`/instances/${serverId}/ports`, {
            body: { internalPort: 8_100, name: "Map" },
            method: "POST",
            token: networker.token,
          })
          assert.strictEqual(added.status, 200, added.text)
          assert.deepStrictEqual(
            asked("instance.network.ports.write").map(({ subject }) => subject),
            [`cli/${networker.id}/networker`]
          )
          const listed = yield* askCliApi(`/instances/${serverId}/ports`, {
            token: networker.token,
          })
          assert.deepStrictEqual(
            (
              (listed.body?.ports ?? []) as Array<{
                externalPort: number
                name: string
              }>
            ).map(({ externalPort, name }) => `${name} ${externalPort}`),
            ["Default Server 25565", "Voice chat 24454", "Map 30000"]
          )
        })
    )

    // Creating an App makes its database as an operation of its own, and
    // its Relay is asked by what makes each: all of it is the CLI's.
    it.effect(
      "creates an App and its database as the CLI, and records both as the CLI's",
      () =>
        Effect.gen(function* () {
          const { credentialId, tokens } = yield* seed
          // An App Brick of the administrator's own whose file is still to
          // be written, so nothing is deployed.
          yield* saveCustomBrickEffect("admin", {
            format: "kiln.brick/v2",
            kind: "app",
            metadata: {
              id: "kiln-test-site",
              name: "Site",
              summary: "An example.",
              author: "Kiln",
            },
            deploy: { type: "compose", path: "compose.yaml" },
            source: "https://bricks.example/site.yml",
          })

          const created = yield* askCliApi("/apps", {
            body: {
              relayId,
              brick: "kiln-test-site",
              name: "Site",
              idempotencyKey: randomUUID(),
              database: { brick: "postgres" },
            },
            method: "POST",
            token: tokens.admin,
          })

          assert.strictEqual(created.status, 200, created.text)
          const subject = `cli/${credentialId}/admin`
          assert.deepStrictEqual(
            [
              "database.provision.prepare",
              "database.provision.claim",
              "app.provision.prepare",
              "app.provision.claim",
            ].map((operation) => asked(operation).map((r) => r.subject)),
            [[subject], [subject], [subject], [subject]]
          )
          const sql = yield* SqlClient.SqlClient
          const audited = yield* sql<{
            action: string
            actor_credential_id: string | null
            actor_kind: string
          }>`
            SELECT action, actor_kind, actor_credential_id
              FROM ${sql(databaseTableName("audit_event"))}
             WHERE action IN ('app.create', 'database.create')
             ORDER BY action
          `.pipe(
            Effect.filterOrFail((rows) => rows.length === 2),
            Effect.eventually
          )
          assert.deepStrictEqual(
            audited.map((row) => ({ ...row })),
            [
              {
                action: "app.create",
                actor_credential_id: credentialId,
                actor_kind: "cli",
              },
              {
                action: "database.create",
                actor_credential_id: credentialId,
                actor_kind: "cli",
              },
            ]
          )
        })
    )

    // A link to a Brick can carry a token of its own: one Kiln refuses
    // isn't said back.
    it.effect("doesn't say back the address of a Brick it refuses", () =>
      Effect.gen(function* () {
        const { tokens } = yield* seed
        const refused = yield* askCliApi("/databases", {
          body: {
            relayId,
            // Written as an address needn't be, and still one.
            brick: "HTTPS://bricks.example/private.yml?token=kiln-marker-7f3a",
            name: "Data",
            idempotencyKey: randomUUID(),
          },
          method: "POST",
          token: tokens.admin,
        })

        assert.strictEqual(refused.status, 404, refused.text)
        assert.notInclude(refused.text, "kiln-marker-7f3a")
      })
    )

    it.effect(
      "merges the startup variables a request gives into the server's, however many ask at once",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const startup = (variables: Record<string, string>) =>
            askCliApi(`/instances/${serverId}/startup`, {
              body: { start: false, variables },
              method: "PATCH",
              token: tokens.admin,
            })
          const answers = yield* Effect.all(
            [startup({ motd: "Hello" }), startup({ memory: "2G" })],
            { concurrency: "unbounded" }
          )
          for (const answer of answers) {
            assert.strictEqual(answer.status, 200, answer.text)
            assert.notInclude(answer.text, "rcon-password-never-shown")
            assert.strictEqual(answer.body?.name, "Survival")
          }
          assert.deepStrictEqual(relay.servers.get(serverId)?.variables, {
            memory: "2G",
            motd: "Hello",
            rcon_password: "rcon-password-never-shown",
          })
          // Limits are their own endpoint's, never sent with startup.
          for (const { payload } of asked("instance.startup.write")) {
            assert.isUndefined(payload.limits)
            assert.isUndefined(payload.diskLimitBytes)
          }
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

    // A request's key is the asker's: sent again, it creates the same
    // server; the same key from someone else creates theirs.
    it.effect(
      "creates one game server however often a request is sent, and one for each person",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          yield* insertUser("other-admin", { ...verified, role: "admin" })
          const { token: creator } = yield* insertCliCredential("other-admin")
          const request = {
            brick: testBrickSource,
            idempotencyKey: randomUUID(),
            name: "Creative",
            relayId,
            start: false,
          }
          const create = (token: string) =>
            askCliApi("/servers", { body: request, method: "POST", token })

          const first = yield* create(tokens.admin)
          assert.strictEqual(first.status, 200, first.text)
          const again = yield* create(tokens.admin)
          assert.strictEqual(again.status, 200, again.text)
          assert.strictEqual(again.body?.id, first.body?.id)
          const theirs = yield* create(creator)
          assert.strictEqual(theirs.status, 200, theirs.text)
          assert.notStrictEqual(theirs.body?.id, first.body?.id)

          assert.sameMembers(
            [...relay.servers.keys()],
            [serverId, first.body?.id, theirs.body?.id]
          )
        })
    )

    // An App has no final backup, and a database whose engine has no dumps
    // has none either: one asked for is refused, never skipped.
    it.effect(
      "refuses a final backup that can't be taken, deleting nothing",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const appId = "c".repeat(12)
          const redisId = "b".repeat(12)
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            name: "Site",
            relayId,
          })
          yield* createManagedDatabaseRecordEffect({
            brickId: "redis",
            brickSource: "https://bricks.example/redis.yml",
            createdBy: "admin",
            databaseId: redisId,
            databaseName: "cache",
            engine: "redis",
            internalPort: 6379,
            name: "Cache",
            password: "secret",
            relayId,
            username: "cache",
          })
          const directory = yield* InstanceDirectory
          yield* directory.claim("app", appId, relayId)
          yield* directory.claim("database", redisId, relayId)

          for (const [id, confirmation] of [
            [appId, "Site"],
            [redisId, "Cache"],
          ] as const) {
            const refused = yield* askCliApi(`/instances/${id}`, {
              body: {
                confirmation,
                finalBackup: true,
                password: "",
                storageId: null,
              },
              method: "DELETE",
              token: tokens.admin,
            })
            assert.strictEqual(refused.status, 400, refused.text)
            assert.include(
              String(refused.body?.message),
              "Delete it without a final backup"
            )
          }
          assert.lengthOf(yield* selectRows("resource_deletion"), 0)
        })
    )

    // A backup, or what to back up, that the caller can't see answers as
    // one that doesn't exist.
    it.effect("tells no one of a backup or a Relay they can't see", () =>
      Effect.gen(function* () {
        const { tokens } = yield* seed
        yield* insertUser("stranger", verified)
        const { token } = yield* insertCliCredential("stranger")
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

        const answer = (path: string, body: Record<string, unknown>) =>
          askCliApi(path, { body, method: "POST", token }).pipe(
            Effect.map(({ body, status }) => ({
              ...body,
              requestId: null,
              status,
            }))
          )
        assert.deepStrictEqual(
          yield* answer("/backups", { storageId: null, targetId: relayId }),
          yield* answer("/backups", {
            storageId: null,
            targetId: "e".repeat(12),
          })
        )
        assert.deepStrictEqual(
          yield* answer(`/backups/${backupId}/restore`, {
            safetyBackup: false,
          }),
          yield* answer(`/backups/${randomUUID()}/restore`, {
            safetyBackup: false,
          })
        )
        // Whoever may see them is answered about them.
        const seen = yield* askCliApi(`/backups/${backupId}/restore`, {
          body: { safetyBackup: false },
          method: "POST",
          token: tokens.admin,
        })
        assert.notStrictEqual(seen.status, 404, seen.text)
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
      "refuses a file or a Brick from anywhere but a plain HTTPS address, or a file outside the instance",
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
          // A Brick's address is saved as the caller's custom Brick, so one
          // carrying credentials never reaches it.
          for (const brick of [
            "http://bricks.example.test/paper.yml",
            "https://user:secret@bricks.example.test/paper.yml",
          ]) {
            for (const [path, body] of [
              [
                "/servers",
                {
                  brick,
                  idempotencyKey: randomUUID(),
                  name: "Creative",
                  relayId,
                  start: false,
                },
              ],
              [`/instances/${serverId}/startup`, { brick }],
            ] as const) {
              const refused = yield* askCliApi(path, {
                body,
                method: path === "/servers" ? "POST" : "PATCH",
                token: tokens.admin,
              })
              assert.strictEqual(refused.status, 400, `${path}: ${brick}`)
              assert.strictEqual(refused.body?._tag, "CliInvalid")
            }
          }
          assert.deepStrictEqual(changes(), [])
          assert.lengthOf(yield* selectRows("custom_brick"), 1)
        })
    )

    // Connecting a database to something changes both, so the caller
    // needs each one's network permission, and what they can't read is
    // neither named to them nor connected for them.
    it.effect(
      "connects a database's members, naming only those the caller may read",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const hiddenId = "b".repeat(12)
          const directory = yield* InstanceDirectory
          yield* directory.claim("server", hiddenId, relayId)
          // Neither game server is in Hearth's directory of them yet, as
          // one whose Relay hasn't sent its snapshot isn't: who sees a
          // member is the permissions', never the directory's.
          yield* insertInstance(relayId, hiddenId, { display_name: "Hidden" })
          relay.servers.set(hiddenId, { ...server, id: hiddenId })
          yield* insertUser("networker", verified)
          yield* grant("networker", { id: databaseId, type: "database" }, [
            "database.read",
            "database.network.read",
            "database.network.write",
          ])
          yield* grant("networker", { id: serverId, type: "instance" }, [
            "instance.read",
            "instance.network.write",
          ])
          const networker = (yield* insertCliCredential("networker")).token
          const connections = (token: string) =>
            askCliApi(`/instances/${databaseId}/connections`, { token })
          const connect = (memberId: string, token: string) =>
            askCliApi(`/instances/${databaseId}/connections/${memberId}`, {
              method: "PUT",
              token,
            })

          const none = yield* connections(networker)
          assert.strictEqual(none.status, 200, none.text)
          assert.deepStrictEqual(none.body?.connections, [])

          const connected = yield* connect(serverId, networker)
          assert.strictEqual(connected.status, 200, connected.text)
          const survival = {
            kind: "server",
            id: serverId,
            name: "Survival",
            joined: true,
          }
          assert.deepStrictEqual(connected.body, {
            id: databaseId,
            name: "Site data",
            connections: [survival],
          })

          // One they can't read is one that doesn't exist.
          const hidden = yield* connect(hiddenId, networker)
          const unknown = yield* connect("e".repeat(12), networker)
          assert.strictEqual(hidden.status, 404, hidden.text)
          assert.deepStrictEqual(
            { ...hidden.body, requestId: null },
            { ...unknown.body, requestId: null }
          )
          assert.deepStrictEqual([...relay.members.keys()], [serverId])

          // Connected by someone who may read it, it isn't named to them.
          const byAdmin = yield* connect(hiddenId, tokens.admin)
          assert.strictEqual(byAdmin.status, 200, byAdmin.text)
          assert.lengthOf(byAdmin.body?.connections as Array<unknown>, 2)
          const seen = yield* connections(networker)
          assert.deepStrictEqual(seen.body?.connections, [survival])

          const disconnected = yield* askCliApi(
            `/instances/${databaseId}/connections/${serverId}`,
            { method: "DELETE", token: networker }
          )
          assert.strictEqual(disconnected.status, 200, disconnected.text)
          assert.deepStrictEqual(disconnected.body?.connections, [])
          // A reader without the database's network permission connects
          // nothing.
          const reader = yield* connect(serverId, tokens.reader)
          assert.strictEqual(reader.status, 403, reader.text)
          assert.deepStrictEqual([...relay.members.keys()], [hiddenId])

          // Without the database's network permission, what it is
          // connected to isn't theirs to know, rather than nothing.
          const unlisted = yield* connections(tokens.reader)
          assert.strictEqual(unlisted.status, 403, unlisted.text)
          assert.strictEqual(unlisted.body?._tag, "CliForbidden")
        })
    )

    it.effect(
      "finds no database the caller can't read, on any of its connections' endpoints",
      () =>
        Effect.gen(function* () {
          yield* seed
          // They may read and change the game server, never the database.
          yield* insertUser("player", verified)
          yield* grant("player", { id: serverId, type: "instance" }, [
            "instance.read",
            "instance.network.write",
          ])
          const player = (yield* insertCliCredential("player")).token
          for (const [suffix, method] of [
            ["", "GET"],
            [`/${serverId}`, "PUT"],
            [`/${serverId}`, "DELETE"],
          ] as const) {
            const hidden = yield* askCliApi(
              `/instances/${databaseId}/connections${suffix}`,
              { method, token: player }
            )
            const unknown = yield* askCliApi(
              `/instances/${"e".repeat(12)}/connections${suffix}`,
              { method, token: player }
            )
            assert.strictEqual(hidden.status, 404, `${method}: ${hidden.text}`)
            assert.deepStrictEqual(
              { ...hidden.body, requestId: null },
              { ...unknown.body, requestId: null },
              method
            )
          }
          assert.deepStrictEqual([...relay.members.keys()], [])
        })
    )

    // Connecting changes the member too, so seeing it isn't enough.
    it.effect(
      "connects no member the caller may read but not change, of any kind",
      () =>
        Effect.gen(function* () {
          yield* seed
          const appId = "c".repeat(12)
          const otherDatabaseId = "f".repeat(12)
          yield* createAppRecordEffect({
            appId,
            createdBy: "owner",
            name: "Shop",
            relayId,
          })
          yield* createManagedDatabaseRecordEffect({
            brickId: "postgres",
            brickSource: "https://bricks.example/postgres.yml",
            createdBy: "owner",
            databaseId: otherDatabaseId,
            databaseName: "cache",
            engine: "postgres",
            internalPort: 5432,
            name: "Cache",
            password: "db-password-never-shown",
            relayId,
            username: "cache",
          })
          yield* insertUser("networker", verified)
          yield* grant("networker", { id: databaseId, type: "database" }, [
            "database.read",
            "database.network.read",
            "database.network.write",
          ])
          // Each member's own read, and its network permission's
          // neighbours, but never its own.
          yield* grant("networker", { id: serverId, type: "instance" }, [
            "instance.read",
            "instance.network.read",
          ])
          // An App is granted from its Relay.
          yield* grant("networker", { id: relayId, type: "relay" }, [
            "app.read",
          ])
          yield* grant("networker", { id: otherDatabaseId, type: "database" }, [
            "database.read",
            "database.network.read",
          ])
          const networker = (yield* insertCliCredential("networker")).token
          for (const memberId of [serverId, appId, otherDatabaseId]) {
            const refused = yield* askCliApi(
              `/instances/${databaseId}/connections/${memberId}`,
              { method: "PUT", token: networker }
            )
            assert.strictEqual(refused.status, 403, refused.text)
            assert.strictEqual(refused.body?._tag, "CliForbidden")
          }
          assert.deepStrictEqual([...relay.members.keys()], [])
        })
    )
  })
})

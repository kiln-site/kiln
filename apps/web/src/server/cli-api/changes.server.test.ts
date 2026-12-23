import { generateKeyPairSync, randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  CliApi,
  CliChanges,
  relayInstanceSchema,
  relaySnapshotSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, afterEach, beforeAll, vi } from "vite-plus/test"

import { encryptWithKeyring } from "../../../keyring.mjs"

import {
  loadAppGitHubSourceEffect,
  saveAppGitHubSourceEffect,
} from "@/effect/app-deployments"
import { saveCustomBrickEffect } from "@/effect/custom-bricks"
import { RelayUnavailableError } from "@/effect/errors"
import { InstanceDirectory } from "@/effect/instance-ids"
import {
  createAppRecordEffect,
  loadAppConfigEffect,
  type AppKilnFile,
} from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import {
  deployAppKind,
  deployPushedAppsEffect,
  startAppDeploymentPolling,
  stopAppDeploymentPolling,
} from "@/lib/app-deployments.server"
import { databaseTableName } from "@/lib/database-config"
import { listActivityAuditEvents } from "@/lib/hearth-audit.server"
import { betterAuthSecrets } from "@/lib/environment"
import type { AccessPermission } from "@/lib/permissions"
import { activeOperations } from "@/operations/records"
import { testBrick, testBrickSource } from "@/test/bricks"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { policyDefaults } from "@/migrations/0134_policy_defaults"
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
  // An App's web routes, as its Relay keeps them.
  routes: [] as Array<Record<string, unknown>>,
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
// Kiln's own catalog is fetched. Use the Bricks in this repository.
vi.mock("@/server/brick-catalogs.server", async (importOriginal) => {
  const { readFileSync } = await import("node:fs")
  const { Result } = await import("effect")
  const { brickSchema, parseYaml } = await import("@workspace/contracts")
  const parse = (text: string) =>
    Result.getOrThrow(parseYaml(text)) as Record<string, unknown>
  return {
    ...(await importOriginal<
      typeof import("@/server/brick-catalogs.server")
    >()),
    defaultBrickCatalog: async () => ({
      bricks: ["postgres", "compose"].map((id) =>
        brickSchema.parse({
          ...parse(
            readFileSync(
              new URL(`../../../../bricks/current/${id}.yml`, import.meta.url),
              "utf8"
            )
          ),
          source: `https://bricks.example/${id}.yml`,
        })
      ),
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

// GitHub, for the repository an App deploys from: any installation's token
// reads it, and its Kiln file builds its Dockerfile.
const initialCommit = "f".repeat(40)
const pushedCommit = "a".repeat(40)
let branchHead = initialCommit
const github = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.pathname.endsWith("/access_tokens")) {
    return Response.json({
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      token: "installation-token",
    })
  }
  if (url.pathname === "/repos/octo/site") {
    return Response.json({
      default_branch: "main",
      full_name: "octo/site",
      html_url: "https://github.com/octo/site",
      id: 100,
      private: true,
    })
  }
  if (url.pathname === "/repos/octo/site/branches/main") {
    return Response.json({
      commit: { commit: { message: "Add Kiln file" }, sha: initialCommit },
      name: "main",
    })
  }
  if (url.pathname === "/repos/octo/site/commits/main") {
    // A push lands while Hearth polls two Apps on the same branch.
    const sha = branchHead
    branchHead = pushedCommit
    return Response.json({
      author: null,
      commit: { author: null, message: "Update site" },
      sha,
    })
  }
  if (
    url.pathname === "/repos/octo/site/git/trees/main" ||
    url.pathname === `/repos/octo/site/git/trees/${initialCommit}`
  ) {
    return Response.json({
      sha: initialCommit,
      tree: ["Dockerfile", "kiln.yaml"].map((path) => ({
        path,
        sha: "e".repeat(40),
        type: "blob",
      })),
      truncated: false,
    })
  }
  if (url.pathname === "/repos/octo/site/contents/kiln.yaml") {
    const text =
      "format: kiln.file/v1\nbuild: { type: dockerfile, path: Dockerfile }\n"
    return Response.json({
      content: Buffer.from(text).toString("base64"),
      encoding: "base64",
      size: text.length,
      type: "file",
    })
  }
  return Response.json({ message: "Not Found" }, { status: 404 })
})

// Effect's fetch client keeps the first `fetch` it sees.
beforeAll(() => {
  vi.stubGlobal("fetch", github)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const connectionId = "11111111-1111-4111-8111-111111111111"
// A GitHub source of the administrator's, installed on their account.
const insertGitHubConnection = Effect.suspend(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  return insertRows("github_connection", {
    id: connectionId,
    owner_user_id: "admin",
    app_id: 4242,
    app_slug: "kiln-test",
    app_name: "Kiln test",
    app_url: "https://github.com/apps/kiln-test",
    app_owner_login: "octo",
    client_id: "Iv1.test",
    credentials_ciphertext: encryptWithKeyring(
      JSON.stringify({
        clientSecret: "client-secret",
        privateKey: privateKey.export({ format: "pem", type: "pkcs1" }),
        webhookSecret: null,
      }),
      betterAuthSecrets(),
      "kiln-github-app-credentials"
    ),
    webhook_active: true,
    installation_id: 777,
    account_login: "octo",
    account_type: "User",
    repository_selection: "all",
    suspended: false,
    trust_maintainers: false,
    created_at: 0,
    updated_at: 0,
  })
})

// An App that deploys octo/site's Dockerfile, owned by `owner`.
const githubApp = (appId: string, owner: string, kilnFile?: AppKilnFile) =>
  Effect.gen(function* () {
    yield* createAppRecordEffect({
      appId,
      createdBy: owner,
      deploys: {
        sourceType: "github",
        command: "serve",
        ports: [{ hostPort: 8080, containerPort: 80, protocol: "tcp" }],
      },
      environment: "SECRET_KEY=from-the-file\n",
      ...(kilnFile ? { kilnFile } : {}),
      name: "From GitHub",
      relayId,
    })
    yield* saveAppGitHubSourceEffect({
      appId,
      autoDeploy: false,
      branch: "main",
      build: "dockerfile",
      connectionId,
      createdBy: owner,
      path: "Dockerfile",
      repository: "octo/site",
      repositoryId: 100,
    })
  })

// Who Hearth's audit says made each change of `action` to `targetId` that
// was made, once there are `count` of them: its record is written off the
// request's path.
const auditedAs = (action: string, targetId: string, count: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql<{
      actor_credential_id: string | null
      actor_kind: string
    }>`
      SELECT actor_kind, actor_credential_id
        FROM ${sql(databaseTableName("audit_event"))}
       WHERE action = ${action} AND target_id = ${targetId}
         AND outcome = 'succeeded'
    `.pipe(
      Effect.filterOrFail((found) => found.length >= count),
      Effect.eventually
    )
    return rows.map((row) => ({ ...row }))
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

// Include deployments that already finished, even if they failed.
const deployments = selectRows<{ kind: string }>("operation").pipe(
  Effect.map((rows) => rows.filter(({ kind }) => kind === deployAppKind))
)

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* policyDefaults.run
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
  relay.routes = []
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
        // The volumes an App's saved configuration mounts.
        case "app.volumes.write":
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
        // An App's web routes: one still marked from a Kiln file it
        // followed before, which following one again takes off.
        case "instance.network.routes.read":
          return routeState()
        case "instance.network.routes.write":
          relay.routes = (payload.routes as Array<Record<string, unknown>>).map(
            (route, index) => ({ ...route, id: route.id ?? `0000000${index}` })
          )
          return routeState()
        case "tunnel.list":
        case "app.list":
          return []
      }
      throw new Error(`Unexpected Relay request: ${operation}`)
    }
  )
  return { credentialId, tokens }
})

// An App's web routes as its Relay answers.
const routeState = () => ({
  compresses: true,
  edgeConnected: true,
  message: "Ready",
  proxyConnected: true,
  requiresRestart: false,
  routes: relay.routes,
  status: "ready",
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
              `/instances/${serverId}/domains/shop.example.com/certificate`,
              "POST",
              { action: "force" },
            ],
            [`/instances/${serverId}/domains/sync`, "POST", {}],
            [`/instances/${databaseId}/domains/sync`, "POST", {}],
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
      "lets a game server's ports and DNS be changed only as its network permissions allow",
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
          // They can sync this server's DNS. It has no managed records.
          const synced = yield* askCliApi(
            `/instances/${serverId}/domains/sync`,
            {
              method: "POST",
              token: networker.token,
            }
          )
          assert.strictEqual(synced.status, 200, synced.text)
          assert.deepStrictEqual(synced.body, { synced: 0 })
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
          // A local file is saved even when the first deployment is deferred.
          const file = "services:\n  web:\n    image: nginx\n"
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
              source: { file },
              deploy: false,
            },
            method: "POST",
            token: tokens.admin,
          })

          assert.strictEqual(created.status, 200, created.text)
          assert.isNull(created.body?.sourceError)
          assert.isNull(created.body?.deployError)
          const app = yield* loadAppConfigEffect(
            relayId,
            String(created.body?.id)
          )
          assert.strictEqual(app?.config.compose, file)
          assert.isEmpty(yield* deployments)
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

    it.effect(
      "can deploy a repository Brick once with pushes disabled or defer both",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          yield* insertGitHubConnection
          for (const name of ["deferred", "immediate"]) {
            const made = yield* askCliApi("/apps", {
              body: {
                relayId,
                name,
                brick: "compose",
                source: { repository: "octo/site", autoDeploy: false },
                ...(name === "deferred" ? { deploy: false } : {}),
                idempotencyKey: randomUUID(),
              },
              method: "POST",
              token: tokens.admin,
            })
            assert.strictEqual(made.status, 200, made.text)
            assert.isNull(made.body?.sourceError, made.text)
            const source = yield* loadAppGitHubSourceEffect(
              String(made.body?.id)
            )
            assert.isFalse(source?.autoDeploy)
            if (name === "deferred") {
              assert.strictEqual(source?.baselineCommit, initialCommit)
              assert.isEmpty(yield* deployments)
            } else {
              assert.isNotEmpty(yield* deployments)
            }
          }
        })
    )

    it.effect(
      "keeps the first deployment deferred through polling but picks up a new push",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          yield* insertGitHubConnection
          for (const mode of ["follow", "init"] as const) {
            const made = yield* askCliApi("/apps/kiln-file", {
              body: {
                relayId,
                name: mode,
                repository: "octo/site",
                mode,
                deploy: false,
                idempotencyKey: randomUUID(),
              },
              method: "POST",
              token: tokens.admin,
            })
            assert.strictEqual(made.status, 200, made.text)
            assert.isNull(made.body?.sourceError, made.text)
            const id = String(made.body?.id)
            const app = yield* loadAppConfigEffect(relayId, id)
            assert.strictEqual(
              app?.kilnFile?.commit ?? null,
              mode === "follow" ? initialCommit : null
            )
            assert.deepInclude(yield* loadAppGitHubSourceEffect(id), {
              autoDeploy: true,
              baselineCommit: initialCommit,
            })
          }
          // A delayed webhook for the commit already present isn't a new push.
          yield* deployPushedAppsEffect({
            actor: null,
            branch: "main",
            commitSha: initialCommit,
            connectionId,
            repositoryId: 100,
          })
          assert.isEmpty(yield* deployments)

          // With no webhook, a poll finds the push. Leave the Relay offline
          // so what the poll asks for stays queued.
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE ${sql(databaseTableName("github_connection"))} SET webhook_active = 0`
          yield* sql`UPDATE ${sql(databaseTableName("relay"))} SET enabled = 0`
          branchHead = initialCommit
          startAppDeploymentPolling()
          const queued = yield* activeOperations(deployAppKind).pipe(
            Effect.map((rows) => rows.map(({ input }) => input.commit?.value)),
            Effect.filterOrFail((commits) => commits.includes(pushedCommit)),
            Effect.eventually,
            Effect.ensuring(Effect.promise(stopAppDeploymentPolling))
          )
          assert.deepStrictEqual(queued, [pushedCommit])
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
            body: { kind: "server", storageId, targetId: serverId },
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
          yield* answer("/backups", {
            kind: "platform",
            storageId: null,
            targetId: relayId,
          }),
          yield* answer("/backups", {
            kind: "platform",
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

    // An App's environment is changed by variable and read by name: no
    // answer or refusal says a value back, a variable someone else saves
    // meanwhile stays, and only those who may configure the App learn the
    // names.
    it.effect(
      "changes an App's variables by name in its lane, never saying a value back",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const appId = "c".repeat(12)
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            deploys: { sourceType: "image", image: "nginx:alpine" },
            environment: [
              "# Database",
              "DATABASE_URL=postgres://u:value-one@db/site",
              "MODE=dev",
              "",
            ].join("\n"),
            name: "Site",
            relayId,
          })
          yield* (yield* InstanceDirectory).claim("app", appId, relayId)
          const values = ["value-one", "value-two", "value-three", "dev"]
          const path = `/instances/${appId}/environment`
          const change = (
            body: Record<string, unknown>,
            token = tokens.admin
          ) => askCliApi(path, { body, method: "PATCH", token })
          const saidNoValue = (text: string) => {
            for (const value of values) assert.notInclude(text, value)
          }

          const listed = yield* askCliApi(path, { token: tokens.admin })
          assert.strictEqual(listed.status, 200, listed.text)
          assert.deepStrictEqual(listed.body, {
            variables: [
              { name: "DATABASE_URL", kilnFile: false },
              { name: "MODE", kilnFile: false },
            ],
          })
          saidNoValue(listed.text)

          // Two people, each changing another variable at once: both land.
          const [first, second] = yield* Effect.all(
            [
              change({
                set: [{ name: "API_KEY", value: "value-two" }],
                unset: [],
              }),
              change({ set: [], unset: ["MODE"] }),
            ],
            { concurrency: "unbounded" }
          )
          for (const answer of [first, second]) {
            assert.strictEqual(answer.status, 200, answer.text)
            saidNoValue(answer.text)
          }
          const saved = yield* loadAppConfigEffect(relayId, appId)
          assert.strictEqual(
            saved?.config.environment,
            [
              "# Database",
              "DATABASE_URL=postgres://u:value-one@db/site",
              "API_KEY=value-two",
              "",
            ].join("\n")
          )

          // A value an environment can't hold is refused without it.
          const refused = yield* change({
            set: [{ name: "TOKEN", value: "value-three\nINJECTED=1" }],
            unset: [],
          })
          assert.strictEqual(refused.status, 400, refused.text)
          assert.strictEqual(refused.body?._tag, "CliInvalid")
          saidNoValue(refused.text)
          assert.notInclude(refused.text, "INJECTED")
          // Nor does its configuration carry any.
          const config = yield* askCliApi(`/instances/${appId}/config`, {
            token: tokens.admin,
          })
          assert.strictEqual(config.status, 200, config.text)
          assert.strictEqual(config.body?.image, "nginx:alpine")
          saidNoValue(config.text)

          // Someone who may only read the App learns no name, and changes
          // nothing. App permissions are granted on its Relay.
          yield* grant("reader", { id: relayId, type: "relay" }, ["app.read"])
          const hidden = yield* askCliApi(path, { token: tokens.reader })
          assert.strictEqual(hidden.status, 403, hidden.text)
          assert.notInclude(hidden.text, "DATABASE_URL")
          assert.notInclude(hidden.text, "API_KEY")
          const forbidden = yield* change(
            { set: [], unset: ["API_KEY"] },
            tokens.reader
          )
          assert.strictEqual(forbidden.status, 403, forbidden.text)
          assert.strictEqual(
            (yield* loadAppConfigEffect(relayId, appId))?.config.environment,
            saved?.config.environment
          )

          // A change that changes nothing saves nothing, asks its Relay
          // nothing and is recorded nowhere, and says so by name.
          const audited = (yield* auditedAs("app.config.update", appId, 2))
            .length
          const asks = changes().length
          for (const [body, said] of [
            [
              { set: [], unset: ["NOPE"] },
              { set: [], unchanged: [], removed: [], notSet: ["NOPE"] },
            ],
            [
              { set: [{ name: "API_KEY", value: "value-two" }], unset: [] },
              { set: [], unchanged: ["API_KEY"], removed: [], notSet: [] },
            ],
          ] as const) {
            const same = yield* change(body)
            assert.strictEqual(same.status, 200, same.text)
            assert.deepInclude(same.body, said)
            saidNoValue(same.text)
          }
          assert.strictEqual(changes().length, asks)
          assert.strictEqual(
            (yield* loadAppConfigEffect(relayId, appId))?.config.environment,
            saved?.config.environment
          )
          // Each variable it names is told apart.
          const mixed = yield* change({
            set: [
              { name: "API_KEY", value: "value-two" },
              { name: "MODE", value: "dev" },
            ],
            unset: ["DATABASE_URL", "NOPE"],
          })
          assert.strictEqual(mixed.status, 200, mixed.text)
          assert.deepStrictEqual(mixed.body, {
            variables: [
              { name: "API_KEY", kilnFile: false },
              { name: "MODE", kilnFile: false },
            ],
            set: ["MODE"],
            unchanged: ["API_KEY"],
            removed: ["DATABASE_URL"],
            notSet: ["NOPE"],
          })
          saidNoValue(mixed.text)
          // Only the change that changed something was recorded.
          assert.lengthOf(
            yield* auditedAs("app.config.update", appId, audited + 1),
            audited + 1
          )

          const events = yield* listActivityAuditEvents({
            reach: { kind: "relay" },
            relayId,
            limit: 100,
          })
          const updates = events.filter(
            (event) =>
              event.target.id === appId && event.action === "app.config.update"
          )
          assert.deepInclude(
            updates.map((event) => event.summary),
            {
              fields: [],
              variables: 2,
            }
          )
          const details = JSON.stringify(updates)
          saidNoValue(details)
          assert.notInclude(details, "API_KEY")
          assert.notInclude(details, "DATABASE_URL")

          // A name the Relay keeps for Docker would set nothing: refused.
          const reserved = yield* change({
            set: [{ name: "DOCKER_HOST", value: "value-three" }],
            unset: [],
          })
          assert.strictEqual(reserved.status, 400, reserved.text)
          assert.strictEqual(reserved.body?._tag, "CliInvalid")
          saidNoValue(reserved.text)
        })
    )

    // What an App runs is changed as its page changes it, by those who may
    // configure it, and never what its Kiln file sets.
    it.effect(
      "changes what an App runs for those who may configure it, refusing what its Kiln file sets",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const appId = "c".repeat(12)
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            deploys: { sourceType: "image", image: "nginx:alpine" },
            name: "Site",
            relayId,
          })
          const configure = (
            id: string,
            body: Record<string, unknown>,
            token = tokens.admin
          ) =>
            askCliApi(`/instances/${id}/config`, {
              body,
              method: "PATCH",
              token,
            })
          const savedOf = (id: string) =>
            loadAppConfigEffect(relayId, id).pipe(
              Effect.map((app) => app?.config)
            )

          const changed = yield* configure(appId, {
            runs: { image: "nginx:1.27-alpine" },
            command: "nginx -g 'daemon off;'",
          })
          assert.strictEqual(changed.status, 200, changed.text)
          const saved = yield* savedOf(appId)
          assert.deepInclude(saved, {
            command: "nginx -g 'daemon off;'",
            image: "nginx:1.27-alpine",
            sourceType: "image",
          })

          // Someone who may only read it changes nothing.
          yield* grant("reader", { id: relayId, type: "relay" }, ["app.read"])
          const forbidden = yield* configure(
            appId,
            { runs: { image: "busybox" } },
            tokens.reader
          )
          assert.strictEqual(forbidden.status, 403, forbidden.text)
          assert.deepStrictEqual(yield* savedOf(appId), saved)

          // What its Kiln file set is changed in its repository.
          const filed = "e".repeat(12)
          yield* insertGitHubConnection
          yield* githubApp(filed, "admin", {
            commit: "f".repeat(40),
            databases: {},
            disconnect: {},
            environment: ["SECRET_KEY"],
            holds: ["command", "healthcheck"],
            limits: {},
            mounts: [],
            path: "kiln.yaml",
            ports: ["80/tcp"],
            primary: false,
          })
          const before = yield* savedOf(filed)
          for (const [path, body] of [
            ["config", { command: "other" }],
            ["config", { healthCheck: "curl -f localhost" }],
            [
              "environment",
              { set: [{ name: "SECRET_KEY", value: "mine" }], unset: [] },
            ],
            ["environment", { set: [], unset: ["SECRET_KEY"] }],
          ] as const) {
            const refused = yield* askCliApi(`/instances/${filed}/${path}`, {
              body,
              method: "PATCH",
              token: tokens.admin,
            })
            assert.strictEqual(refused.status, 409, refused.text)
            assert.strictEqual(refused.body?._tag, "CliConflict")
            assert.include(refused.body?.message, "kiln.yaml")
          }
          assert.deepStrictEqual(yield* savedOf(filed), before)
        })
    )

    // An App's ports are changed one at a time through the operations a
    // game server's are, merged into what Hearth saved once the App's
    // configuration lane is held.
    it.effect(
      "changes one of an App's ports at a time, keeping those saved meanwhile, for those who may configure it",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const appId = "c".repeat(12)
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            deploys: {
              sourceType: "image",
              image: "nginx:alpine",
              ports: [{ hostPort: 8080, containerPort: 80, protocol: "tcp" }],
            },
            name: "Site",
            relayId,
          })
          const portsOf = loadAppConfigEffect(relayId, appId).pipe(
            Effect.map((app) =>
              (app?.config.ports ?? [])
                .map(
                  ({ containerPort, hostPort, protocol }) =>
                    `${hostPort}->${containerPort}/${protocol}`
                )
                .sort()
            )
          )
          const ask = (
            path: string,
            method: "GET" | "POST" | "PATCH" | "DELETE",
            body?: Record<string, unknown>,
            token = tokens.admin
          ) =>
            askCliApi(`/instances/${appId}/ports${path}`, {
              ...(body ? { body } : {}),
              method,
              token,
            })

          // Two added at once each land, beside the one it had.
          const added = yield* Effect.all(
            [
              ask("", "POST", { internalPort: 9000, protocol: "udp" }),
              ask("", "POST", { internalPort: 3000, externalPort: 8081 }),
            ],
            { concurrency: "unbounded" }
          )
          for (const answer of added) {
            assert.strictEqual(answer.status, 200, answer.text)
            assert.isTrue(answer.body?.deployRequired)
          }
          assert.deepStrictEqual(yield* portsOf, [
            "8080->80/tcp",
            "8081->3000/tcp",
            "9000->9000/udp",
          ])

          // Changed by its public port alone, removed by its public port
          // and protocol: only that one.
          const moved = yield* ask("/8080", "PATCH", { internalPort: 81 })
          assert.strictEqual(moved.status, 200, moved.text)
          const removed = yield* ask("/9000-udp", "DELETE")
          assert.strictEqual(removed.status, 200, removed.text)
          const saved = yield* portsOf
          assert.deepStrictEqual(saved, ["8080->81/tcp", "8081->3000/tcp"])
          const listed = yield* ask("", "GET")
          assert.deepStrictEqual(
            ((listed.body?.ports ?? []) as Array<{ id: string }>).map(
              ({ id }) => id
            ),
            ["8080-tcp", "8081-tcp"]
          )

          // A host port is published once for each protocol.
          const twice = yield* ask("/8081-tcp", "PATCH", { externalPort: 8080 })
          assert.strictEqual(twice.status, 400, twice.text)
          assert.strictEqual(twice.body?._tag, "CliInvalid")

          // Someone who may read it changes nothing, and someone who may
          // not read it isn't told it is there.
          yield* grant("reader", { id: relayId, type: "relay" }, ["app.read"])
          const forbidden = yield* ask(
            "/8080-tcp",
            "DELETE",
            undefined,
            tokens.reader
          )
          assert.strictEqual(forbidden.status, 403, forbidden.text)
          yield* insertUser("stranger", verified)
          const stranger = yield* insertCliCredential("stranger")
          const hidden = yield* ask("", "GET", undefined, stranger.token)
          assert.strictEqual(hidden.status, 404, hidden.text)
          assert.notInclude(hidden.text, "8080")
          assert.deepStrictEqual(yield* portsOf, saved)
        })
    )

    // Saved twice at one public port and protocol, as an App made before
    // the save refused it could be, it can't deploy. Each of the two is
    // named with its internal port too, so one is removed and the other
    // kept.
    it.effect(
      "names each of an App's ports saved twice at one public port, so one of them is removed",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const appId = "8".repeat(12)
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            deploys: {
              sourceType: "image",
              image: "nginx:alpine",
              ports: [
                { hostPort: 8080, containerPort: 80, protocol: "tcp" },
                { hostPort: 8080, containerPort: 81, protocol: "tcp" },
                { hostPort: 9000, containerPort: 9000, protocol: "udp" },
              ],
            },
            name: "Twice",
            relayId,
          })
          const ask = (
            named: string,
            method: "GET" | "PATCH" | "DELETE",
            body?: object
          ) =>
            askCliApi(`/instances/${appId}/ports${named}`, {
              ...(body ? { body } : {}),
              method,
              token: tokens.admin,
            })
          const portsOf = loadAppConfigEffect(relayId, appId).pipe(
            Effect.map((app) =>
              app?.config.ports.map(
                ({ containerPort, hostPort }) => `${hostPort}:${containerPort}`
              )
            )
          )
          const all = ["8080:80", "8080:81", "9000:9000"]

          // Listed under names that tell them apart.
          const listed = yield* ask("", "GET")
          assert.deepStrictEqual(
            (listed.body as { ports: Array<{ id: string }> }).ports.map(
              ({ id }) => id
            ),
            ["8080-tcp-80", "8080-tcp-81", "9000-udp"]
          )

          // The name they share picks neither, to change or to remove.
          for (const method of ["PATCH", "DELETE"] as const) {
            const shared = yield* ask(
              "/8080-tcp",
              method,
              method === "PATCH" ? { internalPort: 82 } : undefined
            )
            assert.strictEqual(shared.status, 400, shared.text)
            assert.include(shared.text, "8080-tcp-80, 8080-tcp-81")
            assert.deepStrictEqual(yield* portsOf, all)
          }

          // One of them, removed, leaves the other, which the name they
          // shared now names alone.
          const removed = yield* ask("/8080-tcp-81", "DELETE")
          assert.strictEqual(removed.status, 200, removed.text)
          assert.deepStrictEqual(yield* portsOf, ["8080:80", "9000:9000"])
          const changed = yield* ask("/8080-tcp", "PATCH", { internalPort: 82 })
          assert.strictEqual(changed.status, 200, changed.text)
          assert.deepStrictEqual(yield* portsOf, ["8080:82", "9000:9000"])
        })
    )

    it.effect(
      "refuses an App's port its Kiln file or its Compose file publishes, and the ports of a kind without its own",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          const portsOf = (id: string) =>
            loadAppConfigEffect(relayId, id).pipe(
              Effect.map((app) => app?.config.ports)
            )
          const ask = (
            id: string,
            path: string,
            method: "POST" | "PATCH" | "DELETE",
            body?: Record<string, unknown>
          ) =>
            askCliApi(`/instances/${id}/ports${path}`, {
              ...(body ? { body } : {}),
              method,
              token: tokens.admin,
            })

          // What its Kiln file publishes is changed in its repository:
          // that port, and another entry for it at another host port.
          const filed = "e".repeat(12)
          yield* insertGitHubConnection
          yield* githubApp(filed, "admin", {
            commit: "f".repeat(40),
            databases: {},
            disconnect: {},
            environment: [],
            holds: [],
            limits: {},
            mounts: [],
            path: "kiln.yaml",
            ports: ["80/tcp"],
            primary: false,
          })
          const before = yield* portsOf(filed)
          for (const [path, method, body] of [
            ["/8080-tcp", "PATCH", { externalPort: 8081 }],
            ["/8080-tcp", "DELETE", undefined],
            ["", "POST", { internalPort: 80, externalPort: 8082 }],
          ] as const) {
            const refused = yield* ask(filed, path, method, body)
            assert.strictEqual(refused.status, 409, refused.text)
            assert.strictEqual(refused.body?._tag, "CliConflict")
            assert.include(refused.body?.message, "kiln.yaml")
          }
          assert.deepStrictEqual(yield* portsOf(filed), before)

          // A Compose file publishes its own, pasted or its repository's.
          const pasted = "b".repeat(12)
          yield* createAppRecordEffect({
            appId: pasted,
            createdBy: "admin",
            deploys: {
              sourceType: "compose",
              compose: "services:\n  web:\n    image: nginx\n",
            },
            name: "Pasted",
            relayId,
          })
          const repository = "9".repeat(12)
          yield* createAppRecordEffect({
            appId: repository,
            createdBy: "admin",
            deploys: { sourceType: "github" },
            name: "Composed",
            relayId,
          })
          yield* saveAppGitHubSourceEffect({
            appId: repository,
            autoDeploy: false,
            branch: "main",
            build: "compose",
            connectionId,
            createdBy: "admin",
            path: "compose.yaml",
            repository: "octo/site",
            repositoryId: 100,
          })
          for (const id of [pasted, repository]) {
            const ports = yield* portsOf(id)
            const refused = yield* ask(id, "", "POST", { internalPort: 8000 })
            assert.strictEqual(refused.status, 400, refused.text)
            assert.strictEqual(refused.body?._tag, "CliInvalid")
            assert.deepStrictEqual(yield* portsOf(id), ports)
          }

          // A database has none of its own.
          const database = yield* ask(databaseId, "", "POST", {
            internalPort: 5432,
          })
          assert.strictEqual(database.status, 400, database.text)
          assert.strictEqual(database.body?._tag, "CliInvalid")
        })
    )

    it.effect(
      "saves an App's source as the CLI, refusing a branch or path its page refuses",
      () =>
        Effect.gen(function* () {
          const { credentialId, tokens } = yield* seed
          const appId = "c".repeat(12)
          yield* createAppRecordEffect({
            appId,
            createdBy: "admin",
            deploys: { sourceType: "image", image: "nginx:alpine" },
            name: "Site",
            relayId,
          })
          yield* insertGitHubConnection
          const save = (body: Record<string, unknown>) =>
            askCliApi(`/instances/${appId}/source`, {
              body: {
                repository: "octo/site",
                source: connectionId,
                deploy: false,
                ...body,
              },
              method: "PUT",
              token: tokens.admin,
            })
          // Each would be saved, and never deploy.
          for (const body of [
            { path: "deploy//Dockerfile" },
            { path: "../Dockerfile" },
            { branch: "main..other" },
          ]) {
            const refused = yield* save(body)
            assert.strictEqual(refused.status, 400, refused.text)
            assert.strictEqual(refused.body?._tag, "CliInvalid")
          }
          assert.lengthOf(yield* selectRows("app_github_source"), 0)
          assert.strictEqual(
            (yield* loadAppConfigEffect(relayId, appId))?.config.sourceType,
            "image"
          )
          assert.deepStrictEqual(changes(), [])

          const saved = yield* save({
            branch: "main",
            build: "compose",
            path: "deploy/compose.yaml",
          })
          assert.strictEqual(saved.status, 200, saved.text)
          assert.deepInclude(
            (yield* selectRows<{ branch: string; path: string }>(
              "app_github_source"
            ))[0],
            { branch: "main", path: "deploy/compose.yaml" }
          )
          // Its Relay was told, and the audit records, the CLI saved it.
          const subject = `cli/${credentialId}/admin`
          assert.isNotEmpty(asked("app.volumes.write"))
          for (const request of asked("app.volumes.write")) {
            assert.strictEqual(request.subject, subject)
          }
          assert.deepStrictEqual(
            yield* auditedAs("app.source.save", appId, 1),
            [{ actor_credential_id: credentialId, actor_kind: "cli" }]
          )
        })
    )

    // Following a Kiln file acts as the App's owner from then on, so only
    // they or an administrator may; leaving it needs only to configure it.
    it.effect(
      "follows and leaves an App's Kiln file as the CLI, for its owner or an administrator",
      () =>
        Effect.gen(function* () {
          yield* seed
          const appId = "c".repeat(12)
          yield* insertGitHubConnection
          yield* githubApp(appId, "owner")
          // Neither may deploy it, so following it queues no deployment.
          for (const id of ["owner", "manager"]) {
            yield* insertUser(id, verified)
            yield* grant(id, { id: relayId, type: "relay" }, [
              "app.read",
              "app.manage",
              "instance.network.write",
            ])
          }
          const owner = yield* insertCliCredential("owner")
          const manager = yield* insertCliCredential("manager")
          const path = `/instances/${appId}/kiln-file`
          const follows = () =>
            loadAppConfigEffect(relayId, appId).pipe(
              Effect.map((app) => app?.kilnFile !== null)
            )

          const refused = yield* askCliApi(path, {
            method: "POST",
            token: manager.token,
          })
          assert.strictEqual(refused.status, 409, refused.text)
          assert.strictEqual(refused.body?._tag, "CliConflict")
          assert.isFalse(yield* follows())

          // A route marked by a file it followed before is its owner's
          // again, saved as whoever asked to follow.
          relay.routes = [
            {
              hostname: "site.example.test",
              compress: true,
              httpsRedirect: true,
              id: "00000000",
              kilnFile: true,
              name: "",
              path: null,
              redirect: null,
              service: "app",
              stripPrefix: true,
              targetPort: 80,
              www: "none",
            },
          ]
          const followed = yield* askCliApi(path, {
            method: "POST",
            token: owner.token,
          })
          assert.strictEqual(followed.status, 200, followed.text)
          assert.deepInclude(followed.body, { following: true, changed: true })
          assert.isTrue(yield* follows())
          const subject = `cli/${owner.id}/owner`
          const told = [
            ...asked("instance.network.routes.read"),
            ...asked("instance.network.routes.write"),
            ...asked("app.volumes.write"),
          ]
          assert.isNotEmpty(asked("instance.network.routes.write"))
          for (const request of told) {
            assert.strictEqual(request.subject, subject)
          }
          assert.notProperty(relay.routes[0] ?? {}, "kilnFile")
          assert.deepStrictEqual(
            yield* auditedAs("app.kilnFile.follow", appId, 1),
            [{ actor_credential_id: owner.id, actor_kind: "cli" }]
          )

          // Leaving it needs only to configure it.
          const left = yield* askCliApi(path, {
            method: "DELETE",
            token: manager.token,
          })
          assert.strictEqual(left.status, 200, left.text)
          assert.deepInclude(left.body, { following: false, changed: true })
          assert.isFalse(yield* follows())
          assert.deepStrictEqual(
            yield* auditedAs("app.kilnFile.unfollow", appId, 1),
            [{ actor_credential_id: manager.id, actor_kind: "cli" }]
          )
          // An App that follows none is left as it is, and nothing is
          // asked or recorded.
          const asks = changes().length
          const again = yield* askCliApi(path, {
            method: "DELETE",
            token: manager.token,
          })
          assert.strictEqual(again.status, 200, again.text)
          assert.deepInclude(again.body, { following: false, changed: false })
          assert.strictEqual(changes().length, asks)
          // Recorded before the one above was: still one.
          yield* askCliApi(path, { method: "POST", token: owner.token })
          assert.lengthOf(yield* auditedAs("app.kilnFile.follow", appId, 2), 2)
          assert.lengthOf(
            yield* auditedAs("app.kilnFile.unfollow", appId, 1),
            1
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

    it.effect(
      "tells a change to a game server its Relay failed to create apart from a Relay that can't be reached",
      () =>
        Effect.gen(function* () {
          const { tokens } = yield* seed
          // Its Relay is connected, and keeps it as its provisioning left it.
          relay.servers.set(serverId, {
            ...server,
            containerId: null,
            observedState: "failed",
            provisioning: {
              attempt: 1,
              error: "Memory limit exceeds the node's assignable capacity",
              failedPhase: "preparing",
              phase: "failed",
            },
          })
          for (const [path, method, body] of [
            [`/instances/${serverId}/power`, "POST", { action: "start" }],
            [
              `/instances/${serverId}/files/content`,
              "PUT",
              { content: "motd=Hi", path: "server.properties" },
            ],
            [`/instances/${serverId}/sftp`, "GET", undefined],
            [`/instances/${serverId}/startup`, "PATCH", { variables: {} }],
          ] as const) {
            const refused = yield* askCliApi(path, {
              ...(body === undefined ? {} : { body }),
              method,
              token: tokens.admin,
            })
            assert.strictEqual(refused.status, 409, `${path}: ${refused.text}`)
            assert.strictEqual(refused.body?._tag, "CliConflict", path)
            assert.strictEqual(
              refused.body?.reason,
              "creation_failed",
              refused.text
            )
          }
          assert.deepStrictEqual(changes(), [])

          // Deleting it is what's left, and goes on to its own checks.
          const deletion = yield* askCliApi(`/instances/${serverId}`, {
            body: {
              confirmation: "Survival",
              finalBackup: false,
              password: "not-the-password",
            },
            method: "DELETE",
            token: tokens.admin,
          })
          assert.strictEqual(deletion.body?._tag, "CliForbidden", deletion.text)
        })
    )
  })
})

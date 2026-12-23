import { generateKeyPairSync, randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { appEnvironmentVariables } from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, beforeAll, vi } from "vite-plus/test"

import { policyDefaults } from "@/migrations/0134_policy_defaults"
import { instanceAliases } from "@/effect/instance-aliases"
import { changeTags, listTags } from "@/server/tags.server"
import { runOperation } from "@/operations/operation"
import { changeVariable } from "@/server/value-catalog.server"
import { changeLink, deploymentValues } from "@/server/shared-values.server"
import { saveAppGitHubSourceEffect } from "@/effect/app-deployments"
import { instanceGroupOfEffect } from "@/effect/instance-groups"
import {
  createAppRecordEffect,
  loadAppConfigEffect,
} from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import type { AccessPermission } from "@/lib/permissions"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

// The Relay control channel and GitHub are the external boundaries here.
// The Relay keeps each new instance's job, and the databases each App was
// made connected to.
const relay = vi.hoisted(() => ({
  routes: new Map<
    string,
    {
      hostname: string
      id: string
      path: string
      targetPort: number
    }
  >(),
  connected: new Map<string, ReadonlyArray<string>>(),
  databases: new Map<string, Record<string, unknown>>(),
  jobs: [] as Array<string>,
}))

vi.mock("@/lib/relay-connection", () => ({
  relayConnected: () => true,
  relayConnectionSnapshot: () => null,
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown> & {
      databaseIds?: Array<string>
      recipeDefinition?: {
        inputs?: Array<{ default?: unknown; key: string }>
        type?: string
      }
      variables?: Record<string, unknown>
    }
  ) => {
    switch (operation) {
      case "app.provision.prepare":
        relay.jobs.push(`app:${String(payload.id)}`)
        relay.connected.set(String(payload.id), payload.databaseIds ?? [])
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
      case "database.provision.prepare": {
        relay.jobs.push(`database:${String(payload.id)}`)
        const database = {
          containerId: null,
          createdAt: new Date(0).toISOString(),
          databaseName: payload.databaseName,
          engine: payload.recipeDefinition?.type,
          hostname: `database-${String(payload.id)}`,
          id: payload.id,
          image: "mysql:8.4",
          internalPort: 3306,
          members: [],
          name: payload.name,
          observedState: "provisioning",
          status: "Waiting for Hearth",
          supportsImportExport: true,
        }
        // Made once claimed, on its version as its Brick resolves it.
        const version =
          payload.variables?.version ??
          payload.recipeDefinition?.inputs?.find(({ key }) => key === "version")
            ?.default
        relay.databases.set(String(payload.id), {
          ...database,
          provisioning: { attempt: 0, error: null, phase: "queued" },
          variables: { version },
        })
        return database
      }
      case "instance.network.routes.read": {
        const route = relay.routes.get(String(payload.id))
        return {
          compresses: true,
          edgeConnected: true,
          message: "Ready",
          proxyConnected: true,
          requiresRestart: false,
          routes: route ? [route] : [],
          status: "ready",
        }
      }
      case "instance.deploy": {
        const id = String(payload.id)
        const database = relay.databases.get(id) ?? {}
        relay.jobs.push(`deploy:${id}:${String(payload.variables?.version)}`)
        const deployed = {
          ...database,
          variables: {
            ...(database.variables as Record<string, unknown>),
            ...payload.variables,
          },
        }
        relay.databases.set(id, deployed)
        return deployed
      }
      case "database.list":
        for (const [id, database] of relay.databases) {
          const phase = (database.provisioning as { phase?: string })?.phase
          if (phase !== "pulling_image") continue
          const { provisioning: _, ...made } = database
          relay.databases.set(id, {
            ...made,
            observedState: "running",
            status: "Running",
          })
        }
        // With each App connected to it.
        return [...relay.databases.values()].map((database) => {
          const members = (database.members ?? []) as Array<{ id: string }>
          const connected = [...relay.connected]
            .filter(
              ([app, ids]) =>
                ids.includes(String(database.id)) &&
                !members.some(({ id }) => id === app)
            )
            .map(([id]) => ({
              attached: true,
              hostnames: [],
              id,
              kind: "app",
              pendingHostnames: [],
              saved: true,
            }))
          return { ...database, members: [...members, ...connected] }
        })
      case "database.network.write": {
        const databaseId = String(payload.databaseId)
        // Its Relay finds no database until it is made.
        if (relay.databases.get(databaseId)?.provisioning !== undefined) {
          throw new Error("Database not found")
        }
        const { id } = payload.member as { id: string }
        const connected = (relay.connected.get(id) ?? []).filter(
          (other) => other !== databaseId
        )
        relay.connected.set(
          id,
          payload.connected ? [...connected, databaseId] : connected
        )
        return relay.databases.get(databaseId)
      }
      case "database.provision.claim": {
        // Made in the background: there by the time it is next listed.
        const id = String(payload.databaseId)
        const claimed = relay.databases.get(id) ?? {}
        relay.databases.set(id, {
          ...claimed,
          provisioning: { attempt: 1, error: null, phase: "pulling_image" },
        })
        return { cancelled: false }
      }
      case "app.provision.claim":
        return { cancelled: false }
      default:
        return {}
    }
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
// Catalogs are fetched over the network. This is Kiln's own, with its
// database Bricks as the repository has them.
vi.mock("@/server/brick-catalogs.server", async () => {
  const { readFileSync } = await import("node:fs")
  const { Result } = await import("effect")
  const { brickSchema, parseYaml } = await import("@workspace/contracts")
  const parse = (text: string) =>
    Result.getOrThrow(parseYaml(text)) as Record<string, unknown>
  const bricks = ["mariadb", "mysql", "postgres"].map((id) =>
    brickSchema.parse({
      ...parse(
        readFileSync(
          new URL(`../../../bricks/current/${id}.yml`, import.meta.url),
          "utf8"
        )
      ),
      source: `https://bricks.test/${id}.yml`,
    })
  )
  const mysql = bricks.find((brick) => brick.metadata.id === "mysql")!
  bricks.push({
    ...mysql,
    metadata: { ...mysql.metadata, id: "tagged-mysql" },
    source: "https://bricks.test/tagged-mysql.yml",
    tags: ["Storage", "Shared"],
  })
  return { defaultBrickCatalog: async () => ({ bricks }) }
})
vi.mock(
  import("@/server/web-hostname-access.server"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    generateAppHostnameBestEffort: () => Promise.resolve(),
  })
)

import { encryptWithKeyring } from "../../keyring.mjs"
import {
  applyFollowedKilnFile,
  disconnectDroppedKilnDatabases,
} from "./kiln-file-apply.server"
import { transferResourceOwnershipEffect } from "@/lib/platform-access"
import { unfollowAppKilnFile } from "./kiln-file-follow.server"
import { createAppFromKilnFile } from "./kiln-file-install.server"

// GitHub, for octo/site: its Kiln file builds its Dockerfile beside a
// MySQL database it calls main, and gives its App the variables to reach it.
const mainOnly = `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
databases:
  main: { brick: mysql }
connect:
  main:
    DB_HOST: "{{ host }}"
    DB_PASS: "{{ password }}"
`
// What it says at the commit a deployment reads.
let kilnFile = mainOnly
const head = "f".repeat(40)
const github = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.pathname.endsWith("/access_tokens")) {
    return Response.json({
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      token: "installation-token",
    })
  }
  switch (url.pathname) {
    case "/repos/octo/site":
      return Response.json({
        default_branch: "main",
        full_name: "octo/site",
        html_url: "https://github.com/octo/site",
        id: 100,
        private: true,
      })
    case "/repos/octo/site/branches/main":
      return Response.json({
        commit: { commit: { message: "Add a database" }, sha: head },
        name: "main",
      })
    case `/repos/octo/site/git/trees/${head}`:
      return Response.json({
        sha: head,
        tree: ["Dockerfile", "kiln.yaml"].map((path) => ({
          path,
          sha: "e".repeat(40),
          type: "blob",
        })),
        truncated: false,
      })
    case "/repos/octo/site/contents/kiln.yaml":
      return Response.json({
        content: Buffer.from(kilnFile).toString("base64"),
        encoding: "base64",
        size: kilnFile.length,
        type: "file",
      })
    default:
      return Response.json({ message: "Not Found" }, { status: 404 })
  }
})

// Effect's fetch client keeps the first `fetch` it sees.
beforeAll(() => {
  vi.stubGlobal("fetch", github)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const connectionId = "11111111-1111-4111-8111-111111111111"
// Alice's GitHub source, installed on her account for every repository.
const insertGitHubConnection = Effect.suspend(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  return insertRows("github_connection", {
    id: connectionId,
    owner_user_id: "alice",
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

const relayId = "1".repeat(12)

const person = (id: string): AuthenticatedUser => ({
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

// Bob's, so that all alice may do with it is what her grant gives.
const seedDatabase = (id: string, engine: "mysql" | "postgres") =>
  createManagedDatabaseRecordEffect({
    brickId: engine,
    brickSource: `https://bricks.test/${engine}.yml`,
    createdBy: "bob",
    databaseId: id,
    databaseName: "kiln_main",
    engine,
    internalPort: engine === "mysql" ? 3306 : 5432,
    name: `Bob's ${engine}`,
    password: "bobs-password",
    relayId,
    username: "kiln_user",
  })

const seed = (permissions: ReadonlyArray<AccessPermission>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.routes.clear()
    relay.connected.clear()
    relay.databases.clear()
    relay.jobs.length = 0
    kilnFile = mainOnly
    yield* insertRelay(relayId, { enabled: 1 })
    yield* insertUser("alice", { emailVerifiedAt: new Date(0) })
    yield* insertUser("bob")
    yield* insertGitHubConnection
    const id = randomUUID()
    yield* insertGrant({
      id,
      relayId,
      resourceId: relayId,
      resourceType: "relay",
      state: "active",
      userId: "alice",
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

const create = (
  databases?: Record<string, string>,
  references?: Parameters<typeof createAppFromKilnFile>[1]["references"]
) =>
  Effect.promise(() =>
    createAppFromKilnFile(
      { user: person("alice") },
      {
        connectionId,
        ...(databases ? { databases } : {}),
        ...(references && { references }),
        idempotencyKey: randomUUID(),
        mode: "follow",
        name: "Shop",
        relayId,
        repository: "octo/site",
      }
    ).then(
      (created) => ({ created, refused: null }),
      (refused: unknown) => ({ created: null, refused: String(refused) })
    )
  )

const apps = selectRows<{ app_id: string }>("app")
const databases = selectRows<{
  database_id: string
  name: string
  password_ciphertext?: string
}>("database")

describeMysql("Creating an App from a Kiln file with databases", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "skips privileged Brick defaults while finishing a non-admin install",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "database.create"])
          kilnFile = `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
databases:
  main: { brick: tagged-mysql }
`
          const created = yield* Effect.promise(() =>
            createAppFromKilnFile(
              { user: person("alice") },
              {
                connectionId,
                idempotencyKey: randomUUID(),
                mode: "init",
                name: "Shop",
                relayId,
                repository: "octo/site",
                deploy: false,
              }
            )
          )
          assert.isString(created.tagWarning)
          assert.isNotNull(created?.groupId)
          assert.isNull(created?.sourceFailure)
          assert.deepStrictEqual(yield* selectRows("tag_member"), [])
          assert.deepStrictEqual(yield* selectRows("tag"), [])
        })
    )
    it.effect(
      "keeps the group and source when a tag schedule no longer has an eligible owner",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "database.create"])
          kilnFile = `format: kiln.file/v1
tags: [Nightly]
build: { type: dockerfile, path: Dockerfile }
databases:
  main: { brick: tagged-mysql }
`
          const tag = randomUUID()
          const schedule = randomUUID()
          yield* insertRows("tag", { id: tag, name: "Nightly" })
          yield* insertRows("schedule", {
            created_at: 1,
            updated_at: 1,
            id: schedule,
            created_by: "bob",
            name: "Nightly",
            cron_expression: "0 4 * * *",
            revision: 1,
          })
          yield* insertRows("schedule_tag", {
            schedule_id: schedule,
            tag_id: tag,
          })
          const user: AuthenticatedUser = { ...person("alice"), role: "admin" }
          const made = yield* Effect.promise(() =>
            createAppFromKilnFile(
              { user },
              {
                connectionId,
                idempotencyKey: randomUUID(),
                mode: "init",
                name: "Shop",
                relayId,
                repository: "octo/site",
                deploy: false,
              }
            )
          )
          assert.include(made.tagWarning!, made.id)
          assert.isNull(made.sourceFailure)
          assert.isNotNull(made.groupId)
          const { tags } = yield* listTags(user)
          assert.isEmpty(tags.find((t) => t.id === tag)!.members)
          assert.strictEqual(
            tags.find((t) => t.name === "Storage")!.members[0]?.instanceId,
            made.databases[0]!.id
          )
        })
    )
    it.effect(
      "reuses tags by name and combines file and Brick defaults only for authorized installs",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "database.create"])
          kilnFile = `format: kiln.file/v1
tags: [production, Shared, shared]
build: { type: dockerfile, path: Dockerfile }
databases:
  main: { brick: tagged-mysql, tags: [shared, Nightly] }
`
          const admin: AuthenticatedUser = { ...person("alice"), role: "admin" }
          const { id } = yield* runOperation(
            changeTags,
            { action: "create", name: "Production" },
            { user: admin }
          )
          yield* policyDefaults.run
          const selected = (yield* listTags(admin)).tags.find(
            (tag) => tag.name === "temp:instance"
          )!
          const denied = yield* create()
          assert.include(denied.refused!, "administrators")
          assert.deepStrictEqual(yield* apps, [])
          assert.deepStrictEqual(yield* databases, [])
          const made = yield* Effect.promise(() =>
            createAppFromKilnFile(
              { user: admin },
              {
                tagIds: [selected.id],
                connectionId,
                idempotencyKey: randomUUID(),
                mode: "init",
                name: "Shop",
                relayId,
                repository: "octo/site",
                deploy: false,
              }
            )
          )
          const { tags } = yield* listTags(admin)
          const dbId = made.databases[0]!.id
          assert.equal(tags.length, 5)
          assert.equal(tags.find((t) => t.name === "Production")?.id, id)
          const members = (name: string) =>
            tags
              .find((t) => t.name === name)
              ?.members.map((m) => m.instanceId) ?? []
          assert.sameMembers(members("temp:instance"), [made.id])
          assert.sameMembers(members("Production"), [made.id])
          assert.sameMembers(members("Shared"), [made.id, dbId])
          assert.sameMembers(members("Storage"), [dbId])
          assert.sameMembers(members("Nightly"), [dbId])
        })
    )
    it.effect(
      "resolves the current primary hostname and URL at deploy time and requires a grant for an App named domain",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "app.read"])
          kilnFile = `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
environment:
  SITE_URL: "{{ self.url }}"
mounts:
  - path: /etc/site.conf
    template: true
    content: "host={{ self.domain }}"
`
          const { created, refused } = yield* create()
          assert.isNull(refused)
          const id = created!.id
          const app = yield* loadAppConfigEffect(relayId, id)
          const deploy = deploymentValues(relayId, id, app!.config)
          assert.isTrue(yield* Effect.isFailure(deploy))
          relay.routes.set(id, {
            id: randomUUID(),
            hostname: "shop.example.test",
            path: "/store",
            targetPort: 8080,
          })
          const sent = yield* deploy
          assert.equal(
            appEnvironmentVariables(sent.environment).get("SITE_URL"),
            "https://shop.example.test/store"
          )
          assert.deepStrictEqual(sent.mounts[0]?.source, {
            type: "file",
            content: "host=shop.example.test",
          })
          const other = deploymentValues(relayId, id, {
            ...app!.config,
            environment: "OTHER={{ domain.url }}",
          })
          assert.isTrue(yield* Effect.isFailure(other))
          const sourceId = "123456789aaa"
          relay.routes.set(sourceId, {
            id: randomUUID(),
            hostname: "api.example.test",
            path: "/v1",
            targetPort: 8080,
          })
          yield* createAppRecordEffect({
            appId: sourceId,
            relayId,
            name: "API",
            createdBy: "alice",
          })
          yield* runOperation(
            changeLink,
            {
              relayId,
              appId: id,
              name: "API_HOST",
              alias: "domain",
              source: { id: sourceId, field: "domain" },
            },
            { user: person("alice") }
          )
          // A hostname grant does not approve the URL and its path.
          assert.isTrue(yield* Effect.isFailure(other))
          const linked = yield* deploy
          assert.equal(
            appEnvironmentVariables(linked.environment).get("API_HOST"),
            "api.example.test"
          )
        })
    )
    it.effect(
      "renders only the explicitly selected variable when initializing from a repository",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "relay.configure"])
          const user = person("alice")
          kilnFile = `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
mounts:
  - path: /etc/stats.conf
    template: true
    content: "network={{ env.NETWORK }}"
environment: |
  TOKEN={{ var.TOKEN }}
  NETWORK={{ var.NETWORK }}
  PLUGIN_NETWORK={{ var.NETWORK }}
`
          const { id: sourceId } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              name: "NETWORK_NAME",
              value: "pinewood",
              scope: { kind: "relay", id: relayId },
            },
            { user }
          )
          const { id: tokenId } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              name: "TOKEN",
              value: "personal-token",
              scope: { kind: "personal", id: user.id },
            },
            { user }
          )
          const missing = yield* create()
          assert.isNull(missing.created)
          assert.include(missing.refused ?? "", "TOKEN")
          assert.isEmpty(yield* apps)
          const { id } = yield* Effect.promise(() =>
            createAppFromKilnFile(
              { user },
              {
                connectionId,
                idempotencyKey: randomUUID(),
                mode: "init",
                name: "Stats",
                relayId,
                repository: "octo/site",
                variables: [
                  { name: "NETWORK", sourceId },
                  { name: "TOKEN", sourceId: tokenId },
                ],
              }
            )
          )
          const saved = yield* loadAppConfigEffect(relayId, id)
          assert.isNotNull(saved)
          if (!saved) return
          assert.notInclude(JSON.stringify(saved.config), "pinewood")
          assert.notInclude(JSON.stringify(saved.config), "personal-token")
          const sent = yield* deploymentValues(relayId, id, saved.config)
          assert.equal(
            appEnvironmentVariables(sent.environment).get("TOKEN"),
            "personal-token"
          )
          assert.deepStrictEqual(sent.mounts[0]?.source, {
            type: "file",
            content: "network=pinewood",
          })
          assert.equal(
            appEnvironmentVariables(sent.environment).get("PLUGIN_NETWORK"),
            "pinewood"
          )
          assert.isFalse(
            appEnvironmentVariables(sent.environment).has("NETWORK_NAME")
          )
        })
    )
    it.effect(
      "requires releasing a followed Personal input before an App can change owners",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "app.read"])
          yield* insertUser("next", {
            role: "admin",
            emailVerifiedAt: new Date(0),
          })
          const user = person("alice")
          kilnFile = `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
environment: |
  TOKEN={{ var.TOKEN }}
`
          const { id: sourceId } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "personal", id: user.id },
              name: "TOKEN",
              value: "private",
            },
            { user }
          )
          const { id } = yield* Effect.promise(() =>
            createAppFromKilnFile(
              { user },
              {
                connectionId,
                idempotencyKey: randomUUID(),
                mode: "follow",
                name: "Stats",
                relayId,
                repository: "octo/site",
                variables: [{ name: "TOKEN", sourceId }],
              }
            )
          )
          const transfer = transferResourceOwnershipEffect(user, {
            resourceType: "app",
            resourceId: id,
            relayId,
            userId: "next",
          })
          assert.include((yield* Effect.flip(transfer)).message, "TOKEN")
          const app = { relayId, appId: id }
          const unlink = runOperation(
            changeLink,
            { ...app, name: "TOKEN", source: null },
            { user }
          )
          assert.isTrue(yield* Effect.isFailure(unlink))
          yield* Effect.promise(() => unfollowAppKilnFile({ user }, app))
          yield* unlink
          yield* transfer
          yield* runOperation(
            changeVariable,
            { action: "delete", id: sourceId },
            { user }
          )
        })
    )
    it.effect(
      "makes the database its file names first, connects the App to it, and keeps them as a group",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "database.create"])

          kilnFile =
            mainOnly.split("connect:")[0] +
            "alias: backend\nenvironment: |\n  DB_HOST={{ main.host }}\n  DB_PASS={{ main.password }}\n"
          const { created, refused } = yield* create()
          assert.isNull(refused)
          const appId = created?.id ?? ""

          const [database] = yield* databases
          const databaseId = database?.database_id ?? ""
          const aliases = yield* instanceAliases()
          assert.equal(aliases.get(appId), "backend")
          assert.equal(aliases.get(databaseId), "main")
          // Named as its App is, since it is the only one made.
          assert.strictEqual(database?.name, "Shop")
          assert.deepStrictEqual(relay.jobs, [
            `database:${databaseId}`,
            `app:${appId}`,
          ])
          assert.deepStrictEqual(relay.connected.get(appId), [databaseId])

          // Its variables reach the database made, and are the file's.
          const app = yield* loadAppConfigEffect(relayId, appId)
          const variables = appEnvironmentVariables(
            app?.config.environment ?? ""
          )
          assert.strictEqual(variables.get("DB_HOST"), `database-${databaseId}`)
          assert.isAbove(variables.get("DB_PASS")?.length ?? 0, 20)
          assert.includeMembers(app?.kilnFile?.environment ?? [], [
            "DB_HOST",
            "DB_PASS",
          ])
          assert.deepStrictEqual(app?.kilnFile?.databases, {
            main: databaseId,
          })

          const group = yield* instanceGroupOfEffect(appId)
          assert.strictEqual(group?.name, "Shop")
          assert.sameMembers(
            group?.members.map(({ instanceId }) => instanceId) ?? [],
            [appId, databaseId]
          )
        })
    )

    it.effect(
      "uses a database already there only for someone who may connect it and read its login",
      () =>
        Effect.gen(function* () {
          const bobs = "b".repeat(12)
          for (const missing of [
            "database.network.write",
            "database.credentials.read",
          ] as const) {
            yield* seed(
              (
                [
                  "app.create",
                  "app.manage",
                  "database.network.write",
                  "database.credentials.read",
                ] as const
              ).filter((permission) => permission !== missing)
            )
            yield* seedDatabase(bobs, "mysql")

            const { refused } = yield* create({ main: bobs })

            assert.isNotNull(refused, missing)
            assert.deepStrictEqual(yield* apps, [])
            assert.deepStrictEqual(relay.jobs, [])
          }

          yield* seed([
            "app.create",
            "app.manage",
            "database.network.write",
            "database.credentials.read",
          ])
          yield* seedDatabase(bobs, "mysql")
          kilnFile = mainOnly.replace(
            "brick: mysql",
            "brick: tagged-mysql, tags: [Nightly]"
          )
          const { created } = yield* create({ main: bobs })
          assert.isUndefined(created?.tagWarning)
          assert.isEmpty(yield* selectRows("tag"))
          const appId = created?.id ?? ""
          assert.deepStrictEqual(relay.connected.get(appId), [bobs])
          const app = yield* loadAppConfigEffect(relayId, appId)
          assert.strictEqual(
            appEnvironmentVariables(app?.config.environment ?? "").get(
              "DB_PASS"
            ),
            "bobs-password"
          )
          assert.isNotNull(app)
          if (!app) return
          const send = deploymentValues(relayId, appId, app.config)
          assert.equal(
            appEnvironmentVariables((yield* send).environment).get("DB_PASS"),
            "bobs-password"
          )
          // Nothing was made with it, so nothing is grouped with it.
          assert.isNull(yield* instanceGroupOfEffect(appId))

          // Its login is copied again at each commit, only while she may
          // read it.
          yield* saveSource(appId)
          const sql = yield* SqlClient.SqlClient
          yield* sql`DELETE FROM ${sql(databaseTableName("access_selection"))} WHERE selection_key = ${"database.credentials.read"}`
          assert.isTrue(yield* Effect.isFailure(send))
          assert.include(yield* deployed(appId, "a"), "logins")
        })
    )

    it.effect("won't stand a database of another engine in for one", () =>
      Effect.gen(function* () {
        yield* seed([
          "app.create",
          "app.manage",
          "database.network.write",
          "database.credentials.read",
        ])
        const postgres = "c".repeat(12)
        yield* seedDatabase(postgres, "postgres")

        const { refused } = yield* create({ main: postgres })

        assert.include(refused, "mysql")
        assert.deepStrictEqual(yield* apps, [])
        assert.deepStrictEqual(relay.jobs, [])
      })
    )
  })
})

// Its main database, and a Postgres one it calls cache.
const withCache = `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
databases:
  main: { brick: mysql }
  cache: { brick: postgres }
connect:
  main:
    DB_HOST: "{{ host }}"
    DB_PASS: "{{ password }}"
  cache:
    CACHE_URL: "{{ connection }}"
`

const cacheOnly = (brick: "mysql" | "postgres") => `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
databases:
  cache: { brick: ${brick} }
connect:
  cache:
    CACHE_URL: "{{ connection }}"
`

// A MariaDB database it calls store, on a version.
const store = (version: string) => `format: kiln.file/v1
build: { type: dockerfile, path: Dockerfile }
databases:
  store: { brick: mariadb, inputs: { version: "${version}" } }
`

// Its source, as a deployment finds it.
const saveSource = (appId: string) =>
  saveAppGitHubSourceEffect({
    appId,
    autoDeploy: true,
    branch: "main",
    build: "dockerfile",
    connectionId,
    createdBy: "alice",
    path: "Dockerfile",
    repository: "octo/site",
    repositoryId: 100,
  })

const deployed = (appId: string, commit: string) =>
  Effect.promise(() =>
    applyFollowedKilnFile({
      appId,
      commit: commit.repeat(40),
      relayId,
      repository: "octo/site",
      token: "installation-token",
    }).then(
      () => null,
      (refused: unknown) => String(refused)
    )
  )

describeMysql("Deploying a commit of a followed Kiln file", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keeps an App variable when its recipe drops the line and rejects overwrites before provisioning",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "database.create"])
          const header = mainOnly.split("databases:")[0]!
          kilnFile = header
          const { created } = yield* create()
          const appId = created!.id
          yield* saveSource(appId)
          yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "app", id: appId },
              name: "NETWORK",
              value: "pinewood",
            },
            { user: person("alice") }
          )
          kilnFile = header + "environment: |\n  NETWORK={{ var.NETWORK }}\n"
          assert.isNull(yield* deployed(appId, "a"))
          kilnFile = mainOnly + "environment: |\n  NETWORK=oakcraft\n"
          assert.include(yield* deployed(appId, "b"), "NETWORK")
          assert.isEmpty(yield* databases)
          kilnFile = header
          assert.isNull(yield* deployed(appId, "c"))
          const app = yield* loadAppConfigEffect(relayId, appId)
          const sent = yield* deploymentValues(relayId, appId, app!.config)
          assert.equal(
            appEnvironmentVariables(sent.environment).get("NETWORK"),
            "pinewood"
          )
        })
    )
    it.effect(
      "checks a manually granted instance field before a followed recipe creates a database",
      () =>
        Effect.gen(function* () {
          yield* seed([
            "app.create",
            "app.manage",
            "database.read",
            "database.credentials.read",
            "database.create",
          ])
          kilnFile = mainOnly.split("databases:")[0]!
          const { created } = yield* create()
          const appId = created!.id
          yield* saveSource(appId)
          const id = "bbbbbbbbbbbb"
          yield* seedDatabase(id, "mysql")
          yield* runOperation(
            changeLink,
            {
              relayId,
              appId,
              name: "DB_URL",
              alias: "oak",
              source: { id, field: "connection" },
            },
            { user: person("alice") }
          )
          kilnFile = mainOnly + "environment: |\n  DB_URL=literal\n"
          assert.include(yield* deployed(appId, "a"), "DB_URL")
          assert.deepEqual(
            (yield* databases).map((row) => row.database_id),
            [id]
          )
        })
    )
    it.effect(
      "releases approved instance fields when a followed recipe replaces or removes their lines",
      () =>
        Effect.gen(function* () {
          yield* seed([
            "app.create",
            "app.manage",
            "database.read",
            "database.credentials.read",
          ])
          const sourceId = "bbbbbbbbbbbb"
          yield* seedDatabase(sourceId, "mysql")
          const header = mainOnly.split("databases:")[0] + "environment: |\n"
          kilnFile =
            header + "  PASS={{ oak.password }}\n  LOGIN={{ oak.username }}\n"
          const { created, refused } = yield* create(undefined, [
            { name: "PASS", alias: "oak", field: "password", sourceId },
            { name: "LOGIN", alias: "oak", field: "username", sourceId },
          ])
          assert.isNull(refused)
          const appId = created!.id
          yield* saveSource(appId)
          const env = Effect.gen(function* () {
            const saved = yield* loadAppConfigEffect(relayId, appId)
            const sent = yield* deploymentValues(relayId, appId, saved!.config)
            return appEnvironmentVariables(sent.environment)
          })
          assert.isNull(yield* deployed(appId, "a"))
          assert.equal((yield* env).get("PASS"), "bobs-password")
          kilnFile = header + "  PASS=local\n  OTHER={{ oak.username }}\n"
          assert.include(yield* deployed(appId, "b"), "Environment")
          kilnFile = header + "  PASS=local\n"
          assert.isNull(yield* deployed(appId, "c"))
          const after = yield* env
          assert.equal(after.get("PASS"), "local")
          assert.isFalse(after.has("LOGIN"))
          kilnFile = header + "  PASS={{ oak.password }}\n"
          assert.include(yield* deployed(appId, "d"), "Environment")
        })
    )
    it.effect(
      "blocks a commit adding a credential to an existing database or picking another instance",
      () =>
        Effect.gen(function* () {
          yield* seed([
            "app.create",
            "app.manage",
            "database.create",
            "database.read",
            "database.credentials.read",
          ])
          kilnFile =
            mainOnly.split("connect:")[0] +
            "environment: |\n  HOST={{ main.host }}\n"
          const { created } = yield* create()
          const appId = created?.id ?? ""
          yield* saveSource(appId)
          const approved = kilnFile
          for (const line of [
            "  PASS={{ main.password }}",
            "  PASS={{ oakcraft.password }}",
            "  PASS={{ var.NEW_INPUT }}",
            'connect:\n  main:\n    PASS: "secret={{ password }}"',
          ]) {
            kilnFile = approved + line + "\n"
            assert.include(yield* deployed(appId, "a"), "Environment")
            const saved = yield* loadAppConfigEffect(relayId, appId)
            assert.isFalse(
              appEnvironmentVariables(saved?.config.environment ?? "").has(
                "PASS"
              )
            )
          }
          const [db] = yield* databases
          yield* runOperation(
            changeLink,
            {
              relayId,
              appId,
              name: "PASS",
              alias: "main",
              source: { id: db!.database_id, field: "password" },
            },
            { user: person("alice") }
          )
          kilnFile = approved + "  PASS={{ main.password }}\n"
          assert.isNull(yield* deployed(appId, "b"))
          const saved = yield* loadAppConfigEffect(relayId, appId)
          const sent = yield* deploymentValues(relayId, appId, saved!.config)
          assert.isAbove(
            appEnvironmentVariables(sent.environment).get("PASS")?.length ?? 0,
            20
          )
        })
    )
    it.effect(
      "makes and connects a database a commit adds, and disconnects and keeps one it drops",
      () =>
        Effect.gen(function* () {
          yield* seed([
            "app.create",
            "app.manage",
            "database.create",
            "database.network.write",
          ])
          const { created } = yield* create()
          const appId = created?.id ?? ""
          yield* saveSource(appId)
          const [main] = yield* databases
          const mainId = main?.database_id ?? ""

          kilnFile = withCache
          assert.isNull(yield* deployed(appId, "a"))
          // Run again, as a deployment cut off is: nothing more is made.
          assert.isNull(yield* deployed(appId, "a"))
          const cache = (yield* databases).find(
            ({ database_id }) => database_id !== mainId
          )
          const cacheId = cache?.database_id ?? ""
          // Beside an App made before, it is named for its key.
          assert.strictEqual(cache?.name, "Shop cache")
          assert.sameMembers(
            [...(relay.connected.get(appId) ?? [])],
            [mainId, cacheId]
          )
          let app = yield* loadAppConfigEffect(relayId, appId)
          assert.deepStrictEqual(app?.kilnFile?.databases, {
            cache: cacheId,
            main: mainId,
          })
          assert.include(
            appEnvironmentVariables(app?.config.environment ?? "").get(
              "CACHE_URL"
            ),
            `database-${cacheId}`
          )

          kilnFile = cacheOnly("postgres")
          assert.isNull(yield* deployed(appId, "b"))
          // Still connected while what the App runs may use it.
          assert.sameMembers(
            [...(relay.connected.get(appId) ?? [])],
            [mainId, cacheId]
          )
          // Put back before a deployment without it succeeded: the same
          // one again, and nothing made.
          kilnFile = withCache
          assert.isNull(yield* deployed(appId, "c"))
          assert.strictEqual((yield* databases).length, 2)
          app = yield* loadAppConfigEffect(relayId, appId)
          assert.deepStrictEqual(app?.kilnFile?.databases, {
            cache: cacheId,
            main: mainId,
          })
          assert.deepStrictEqual(app?.kilnFile?.disconnect, {})

          kilnFile = cacheOnly("postgres")
          assert.isNull(yield* deployed(appId, "d"))
          // An older commit's deployment succeeding disconnects nothing;
          // this one's does, and keeps it.
          const settle = (commit: string) =>
            Effect.promise(() =>
              disconnectDroppedKilnDatabases(relayId, appId, commit.repeat(40))
            )
          yield* settle("c")
          assert.sameMembers(
            [...(relay.connected.get(appId) ?? [])],
            [mainId, cacheId]
          )
          yield* settle("d")
          assert.deepStrictEqual(relay.connected.get(appId), [cacheId])
          assert.sameMembers(
            (yield* databases).map(({ database_id }) => database_id),
            [mainId, cacheId]
          )
          app = yield* loadAppConfigEffect(relayId, appId)
          assert.deepStrictEqual(app?.kilnFile?.databases, {
            cache: cacheId,
          })
          assert.deepStrictEqual(app?.kilnFile?.disconnect, {})
          const variables = appEnvironmentVariables(
            app?.config.environment ?? ""
          )
          assert.isFalse(variables.has("DB_HOST"))

          // Its engine is what it was made as.
          kilnFile = cacheOnly("mysql")
          assert.include(yield* deployed(appId, "e"), "Give the")
          app = yield* loadAppConfigEffect(relayId, appId)
          assert.deepStrictEqual(app?.kilnFile?.databases, {
            cache: cacheId,
          })
          assert.strictEqual((yield* databases).length, 2)
        })
    )

    it.effect(
      "moves a database to a newer version, and never back or to another Postgres major",
      () =>
        Effect.gen(function* () {
          yield* seed([
            "app.create",
            "app.manage",
            "database.create",
            "database.network.write",
            "instance.deploy",
          ])
          kilnFile = store("10.11")
          const { created } = yield* create()
          const appId = created?.id ?? ""
          yield* saveSource(appId)
          const [made] = yield* databases
          const storeId = made?.database_id ?? ""
          relay.jobs.length = 0

          // Another instance connected to it too: not the file's to move.
          const member = (id: string, kind: string) => ({
            attached: true,
            hostnames: [],
            id,
            kind,
            pendingHostnames: [],
            saved: true,
          })
          const there = relay.databases.get(storeId) ?? {}
          relay.databases.set(storeId, {
            ...there,
            members: [member(appId, "app"), member("d".repeat(12), "app")],
          })
          kilnFile = store("11.8")
          assert.include(yield* deployed(appId, "a"), "other instances")
          assert.deepStrictEqual(relay.jobs, [])

          relay.databases.set(storeId, {
            ...there,
            members: [member(appId, "app")],
          })
          assert.isNull(yield* deployed(appId, "a"))
          assert.deepStrictEqual(relay.jobs, [`deploy:${storeId}:11.8`])

          for (const [file, refusal] of [
            [store("10.11"), "can't go back"],
            [
              store("11.8").replace("brick: mariadb", "brick: postgres"),
              "can't become",
            ],
          ] as const) {
            relay.jobs.length = 0
            kilnFile = file
            assert.include(yield* deployed(appId, "b"), refusal)
            assert.deepStrictEqual(relay.jobs, [])
          }
        })
    )

    it.effect("keeps a Postgres database on its major version", () =>
      Effect.gen(function* () {
        yield* seed([
          "app.create",
          "app.manage",
          "database.create",
          "database.network.write",
          "instance.deploy",
        ])
        kilnFile = cacheOnly("postgres")
        const { created } = yield* create()
        const appId = created?.id ?? ""
        yield* saveSource(appId)
        relay.jobs.length = 0

        kilnFile = cacheOnly("postgres").replace(
          "{ brick: postgres }",
          '{ brick: postgres, inputs: { version: "16" } }'
        )
        assert.include(yield* deployed(appId, "a"), "Postgres can't move")
        assert.deepStrictEqual(relay.jobs, [])
      })
    )
  })
})

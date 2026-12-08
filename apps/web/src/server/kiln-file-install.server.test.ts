import { generateKeyPairSync, randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { appEnvironmentVariables } from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, beforeAll, vi } from "vite-plus/test"

import { saveAppGitHubSourceEffect } from "@/effect/app-deployments"
import { instanceGroupOfEffect } from "@/effect/instance-groups"
import { loadAppConfigEffect } from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import type { AccessPermission } from "@/lib/permissions"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

// The Relay control channel and GitHub are the external boundaries here.
// The Relay keeps each new instance's job, the databases each App was made
// connected to, the volumes it was asked to make, and each App's routes.
const relay = vi.hoisted(() => ({
  connected: new Map<string, ReadonlyArray<string>>(),
  databases: new Map<string, Record<string, unknown>>(),
  jobs: [] as Array<string>,
  routes: new Map<string, ReadonlyArray<Record<string, unknown>>>(),
  volumes: new Map<string, string>(),
}))

vi.mock("@/lib/relay-connection", () => ({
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
      case "instance.network.routes.read":
      case "instance.network.routes.write": {
        const id = String(payload.id)
        const sent = payload.routes as
          | ReadonlyArray<Record<string, unknown>>
          | undefined
        if (sent) relay.routes.set(id, sent)
        return {
          edgeConnected: true,
          message: "Ready",
          proxyConnected: true,
          requiresRestart: false,
          routes: (relay.routes.get(id) ?? []).map((route, index) => ({
            ...route,
            id: `0000000${index}`,
          })),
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
      case "relay.volumes.create": {
        const id = String(payload.id)
        const name = String(payload.name)
        relay.volumes.set(id, name)
        return {
          createdAt: null,
          dockerName: `kiln-${id.slice(0, 12)}`,
          id,
          kind: "kiln",
          mountpoint: null,
          mounts: [],
          name,
          sizeBytes: null,
          users: [],
        }
      }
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
          new URL(`../../../bricks/bricks/${id}.yml`, import.meta.url),
          "utf8"
        )
      ),
      source: `https://bricks.test/${id}.yml`,
    })
  )
  return { defaultBrickCatalog: async () => ({ bricks }) }
})
vi.mock("@/server/web-hostname-access.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/web-hostname-access.server")
  >()),
  generateAppHostnameBestEffort: () => Promise.resolve(),
}))

import { encryptWithKeyring } from "../../keyring.mjs"
import {
  applyFollowedKilnFile,
  disconnectDroppedKilnDatabases,
} from "./kiln-file-apply.server"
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
    relay.connected.clear()
    relay.databases.clear()
    relay.jobs.length = 0
    relay.routes.clear()
    relay.volumes.clear()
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

const create = (databases?: Record<string, string>) =>
  Effect.promise(() =>
    createAppFromKilnFile(
      { user: person("alice") },
      {
        connectionId,
        ...(databases ? { databases } : {}),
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
      "makes the database its file names first, connects the App to it, and keeps them as a group",
      () =>
        Effect.gen(function* () {
          yield* seed(["app.create", "app.manage", "database.create"])

          const { created, refused } = yield* create()
          assert.isNull(refused)
          const appId = created?.id ?? ""

          const [database] = yield* databases
          const databaseId = database?.database_id ?? ""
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

    // The CLI's answer is all a script has to find what was made: each
    // thing the file made, by the ID that finds it again (a regression:
    // the database's was answered as null).
    it.effect(
      "answers the CLI with the IDs of the database, volume, group and routes made with it",
      () =>
        Effect.gen(function* () {
          yield* seed([
            "app.create",
            "app.manage",
            "database.create",
            "instance.network.write",
          ])
          kilnFile = `${mainOnly}mounts:
  - { path: /srv/images, volume: images }
routes:
  - { hostname: shop.example.test, targetPort: 8080 }
`
          const { token } = yield* insertCliCredential("alice")

          const created = yield* askCliApi("/apps/kiln-file", {
            body: {
              relayId,
              name: "Shop",
              repository: "octo/site",
              mode: "follow",
              source: connectionId,
              idempotencyKey: randomUUID(),
            },
            method: "POST",
            token,
          })

          assert.strictEqual(created.status, 200, created.text)
          const appId = String(created.body?.id)
          const [database] = yield* databases
          const databaseId = database?.database_id ?? ""
          const group = yield* instanceGroupOfEffect(appId)
          const volumes = [...relay.volumes].map(([id, name]) => ({ id, name }))
          assert.lengthOf(volumes, 1)
          const routes = (relay.routes.get(appId) ?? []).map(
            ({ hostname, path }) => ({ hostname, path: path ?? null })
          )
          assert.lengthOf(routes, 1, created.text)
          assert.deepStrictEqual(
            {
              databaseId: created.body?.databaseId,
              databases: created.body?.databases,
              volumes: created.body?.volumes,
              groupId: created.body?.groupId,
              groupError: created.body?.groupError,
              routes: created.body?.routes,
              routeError: created.body?.routeError,
            },
            {
              databaseId,
              databases: [{ id: databaseId, key: "main", made: true }],
              volumes,
              groupId: group?.id,
              groupError: null,
              routes,
              routeError: null,
            }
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
          const { created } = yield* create({ main: bobs })
          const appId = created?.id ?? ""
          assert.deepStrictEqual(relay.connected.get(appId), [bobs])
          const app = yield* loadAppConfigEffect(relayId, appId)
          assert.strictEqual(
            appEnvironmentVariables(app?.config.environment ?? "").get(
              "DB_PASS"
            ),
            "bobs-password"
          )
          // Nothing was made with it, so nothing is grouped with it.
          assert.isNull(yield* instanceGroupOfEffect(appId))

          // Its login is copied again at each commit, only while she may
          // read it.
          yield* saveSource(appId)
          const sql = yield* SqlClient.SqlClient
          yield* sql`DELETE FROM ${sql(databaseTableName("access_selection"))} WHERE selection_key = ${"database.credentials.read"}`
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

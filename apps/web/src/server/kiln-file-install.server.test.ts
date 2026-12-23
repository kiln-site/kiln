import { generateKeyPairSync, randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { appEnvironmentVariables } from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, beforeAll, vi } from "vite-plus/test"

import { saveAppGitHubSourceEffect } from "@/effect/app-deployments"
import { loadAppConfigEffect } from "@/effect/managed-apps"
import { createManagedDatabaseRecordEffect } from "@/effect/managed-databases"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import type { AccessPermission } from "@/lib/permissions"
import { deploymentValues } from "@/server/shared-values.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

import { encryptWithKeyring } from "../../keyring.mjs"

import { applyFollowedKilnFile } from "./kiln-file-apply.server"
import { createAppFromKilnFile } from "./kiln-file-install.server"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

// The Relay control channel and GitHub are the external boundaries here.
// The Relay keeps the databases each App was made connected to.
const relay = vi.hoisted(() => ({
  connected: new Map<string, ReadonlyArray<string>>(),
}))

vi.mock("@/lib/relay-connection", () => ({
  relayConnected: () => true,
  relayConnectionSnapshot: () => null,
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown> & { databaseIds?: Array<string> }
  ) => {
    switch (operation) {
      case "app.provision.prepare":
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
      case "database.list":
        return []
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
// Catalogs are fetched over the network. This is Kiln's own, with its MySQL
// Brick as the repository has it.
vi.mock("@/server/brick-catalogs.server", async () => {
  const { readFileSync } = await import("node:fs")
  const { Result } = await import("effect")
  const { brickSchema, parseYaml } = await import("@workspace/contracts")
  const mysql = Result.getOrThrow(
    parseYaml(
      readFileSync(
        new URL("../../../bricks/current/mysql.yml", import.meta.url),
        "utf8"
      )
    )
  ) as Record<string, unknown>
  const bricks = [
    brickSchema.parse({ ...mysql, source: "https://bricks.test/mysql.yml" }),
  ]
  return { defaultBrickCatalog: async () => ({ bricks }) }
})
vi.mock(
  import("@/server/web-hostname-access.server"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    generateAppHostnameBestEffort: () => Promise.resolve(),
  })
)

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
const bobs = "b".repeat(12)

const seed = (permissions: ReadonlyArray<AccessPermission>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.connected.clear()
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
    yield* createManagedDatabaseRecordEffect({
      brickId: "mysql",
      brickSource: "https://bricks.test/mysql.yml",
      createdBy: "bob",
      databaseId: bobs,
      databaseName: "kiln_main",
      engine: "mysql",
      internalPort: 3306,
      name: "Bob's MySQL",
      password: "bobs-password",
      relayId,
      username: "kiln_user",
    })
  })

// An App of alice's from octo/site, its main database Bob's.
const create = Effect.promise(() =>
  createAppFromKilnFile(
    { user: person("alice") },
    {
      connectionId,
      databases: { main: bobs },
      idempotencyKey: randomUUID(),
      mode: "follow",
      name: "Shop",
      relayId,
      repository: "octo/site",
    }
  ).then(
    ({ id }) => id,
    () => null
  )
)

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

// Why a deployment of the commit was refused, or null once applied.
const deployed = (appId: string) =>
  Effect.promise(() =>
    applyFollowedKilnFile({
      appId,
      commit: "a".repeat(40),
      relayId,
      repository: "octo/site",
      token: "installation-token",
    }).then(
      () => null,
      (refused: unknown) => String(refused)
    )
  )

const installer = [
  "app.create",
  "app.manage",
  "database.network.write",
  "database.credentials.read",
] as const

describeMysql("A Kiln file's use of a database already there", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "takes someone who may connect it and read its login, at each commit",
      () =>
        Effect.gen(function* () {
          for (const missing of [
            "database.network.write",
            "database.credentials.read",
          ]) {
            yield* seed(installer.filter((held) => held !== missing))
            assert.isNull(yield* create, missing)
            assert.deepStrictEqual(yield* selectRows("app"), [])
          }

          yield* seed(installer)
          const appId = (yield* create) ?? ""
          assert.deepStrictEqual(relay.connected.get(appId), [bobs])
          const app = yield* loadAppConfigEffect(relayId, appId)
          const send = deploymentValues(relayId, appId, app!.config)
          assert.equal(
            appEnvironmentVariables((yield* send).environment).get("DB_PASS"),
            "bobs-password"
          )

          // Its login is copied again at each commit, only while she may
          // read it.
          yield* saveSource(appId)
          const sql = yield* SqlClient.SqlClient
          yield* sql`DELETE FROM ${sql(databaseTableName("access_selection"))} WHERE selection_key = ${"database.credentials.read"}`
          assert.isTrue(yield* Effect.isFailure(send))
          assert.include(yield* deployed(appId), "logins")
        })
    )

    it.effect(
      "gives a commit no credential its owner hasn't granted the App",
      () =>
        Effect.gen(function* () {
          yield* seed(installer)
          kilnFile =
            mainOnly.split("connect:")[0] +
            "environment: |\n  HOST={{ main.host }}\n"
          const appId = (yield* create) ?? ""
          yield* saveSource(appId)
          const approved = kilnFile
          for (const line of [
            "  PASS={{ main.password }}",
            "  PASS={{ oakcraft.password }}",
            "  PASS={{ var.NEW_INPUT }}",
            'connect:\n  main:\n    PASS: "secret={{ password }}"',
          ]) {
            kilnFile = approved + line + "\n"
            assert.include(yield* deployed(appId), "Environment")
            const saved = yield* loadAppConfigEffect(relayId, appId)
            assert.isFalse(
              appEnvironmentVariables(saved!.config.environment).has("PASS")
            )
          }
        })
    )
  })
})

import { generateKeyPairSync } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect, Layer, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { afterAll, beforeAll, vi } from "vite-plus/test"

import {
  finishAppDeploymentEffect,
  insertAppDeploymentEffect,
  latestAppDeploymentsEffect,
  saveAppGitHubSourceEffect,
} from "@/effect/app-deployments"
import {
  changeAppEffect,
  createAppRecordEffect,
  loadAppConfigEffect,
  updateAppConfigEffect,
  type AppKilnFile,
} from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { betterAuthSecrets } from "@/lib/environment"
import { databaseTableName } from "@/lib/database-config"
import { operationsTablePrefix } from "@/operations/engine"
import { readmitWaitingOperations } from "@/operations/durable"
import { loadOperation } from "@/operations/records"
import { testOperationsEngine } from "@/operations/test/engine"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

import { encryptWithKeyring } from "../../keyring.mjs"

// The Relay is the only fake: one deployment per app, refusing another
// while it runs, as the Relay does, and an outcome journal by command ID.
const relay = vi.hoisted(() => ({
  count: 0,
  configs: [] as Array<{ environment?: string } | undefined>,
  deployments: new Map<string, { id: string; state: string }>(),
  journal: new Map<string, { result: unknown; status: "succeeded" }>(),
  // Whether it is away when told which volumes an App's configuration
  // mounts, which keeps that configuration from being saved.
  refusesVolumes: false,
  // Whether it turns a save of an instance's web routes away.
  refusesRoutes: false,
  // Each instance's web routes, as it was last sent them.
  routes: new Map<string, Array<{ hostname: string; kilnFile?: true }>>(),
  sent: [] as Array<string>,
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnected: () => true,
  relayJournal: async () => ({ clientId: "hearth-one", journalId: "one" }),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: {
      appId?: string
      config?: { environment?: string }
      id?: string
      operationId?: string
      requests?: Array<{ id: string }>
    },
    _timeout?: number,
    _subject?: string,
    _signal?: AbortSignal,
    frame: { operationId?: string } = {}
  ) => {
    if (operation === "operation.get") {
      return (
        relay.journal.get(payload.operationId ?? "") ?? { status: "unknown" }
      )
    }
    if (operation === "instance.deploy") {
      const appId = payload.id!
      if (relay.deployments.get(appId)?.state === "running") {
        throw new Error("A deployment is already running")
      }
      const deployment = { id: `deployment-${++relay.count}`, state: "running" }
      relay.deployments.set(appId, deployment)
      relay.sent.push(appId)
      relay.configs.push(payload.config)
      const result = relayApp(appId)
      if (frame.operationId) {
        relay.journal.set(frame.operationId, { result, status: "succeeded" })
      }
      return result
    }
    if (operation === "app.list") {
      const id = payload.requests![0]!.id
      return [{ app: relayApp(id), id, view: "detail" }]
    }
    if (
      operation === "instance.network.routes.read" ||
      operation === "instance.network.routes.write"
    ) {
      const sent = (
        payload as { routes?: Array<{ hostname: string; kilnFile?: true }> }
      ).routes
      if (sent && relay.refusesRoutes) throw new Error("Relay is away")
      if (sent) relay.routes.set(payload.id!, sent)
      return {
        edgeConnected: true,
        message: "Ready",
        proxyConnected: true,
        requiresRestart: false,
        routes: (relay.routes.get(payload.id!) ?? []).map((route, index) => ({
          ...route,
          id: `0000000${index}`,
        })),
        status: "ready",
      }
    }
    if (operation === "relay.volumes.create") {
      const made = payload as unknown as { id: string; name: string }
      return {
        createdAt: null,
        dockerName: `kiln-${made.id.slice(0, 8)}`,
        id: made.id,
        kind: "kiln",
        mountpoint: null,
        mounts: [],
        name: made.name,
        sizeBytes: null,
        users: [],
      }
    }
    if (operation === "app.volumes.write" && relay.refusesVolumes) {
      throw new Error("The Relay is offline")
    }
    if (operation === "database.list") return []
    // Every deployment checks its image again afterwards.
    if (operation === "instance.image.check") return []
    return {}
  },
}))

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

// GitHub, for the one repository an App here deploys from: any ref names
// itself as its commit, and the branch's activity says who made each head.
const repositoryId = 99
const pushedBy = vi.hoisted(
  () => new Map<string, { id: number; login: string }>()
)
// The Kiln file the repository has at each commit, as it is written there.
const kilnFiles = vi.hoisted(() => new Map<string, string>())
const github = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.pathname === "/repos/octo/site/contents/kiln.yaml") {
    const text = kilnFiles.get(url.searchParams.get("ref") ?? "")
    return text === undefined
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json({
          content: Buffer.from(text).toString("base64"),
          encoding: "base64",
          size: text.length,
          type: "file",
        })
  }
  if (url.pathname.endsWith("/access_tokens")) {
    return Response.json({
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      token: "installation-token",
    })
  }
  const commit = /^\/repos\/octo\/site\/commits\/(.+)$/u.exec(url.pathname)
  if (commit) {
    return Response.json({
      author: null,
      commit: { author: { name: "Someone" }, message: "Change" },
      sha: commit[1],
    })
  }
  const role = /^\/repos\/octo\/site\/collaborators\/(.+)\/permission$/u.exec(
    url.pathname
  )
  if (role) {
    // Account 3, "keeper", maintains the repository; everyone else writes.
    return Response.json(
      role[1] === "keeper"
        ? { role_name: "maintain", user: { id: 3 } }
        : {
            role_name: "write",
            user: { id: Number(role[1]!.replace("user-", "")) },
          }
    )
  }
  const user = /^\/user\/(\d+)$/u.exec(url.pathname)
  if (user) {
    return Response.json({
      id: Number(user[1]),
      login: user[1] === "3" ? "keeper" : `user-${user[1]}`,
      type: "User",
    })
  }
  if (url.pathname === "/repos/octo/site/activity") {
    return Response.json(
      [...pushedBy].map(([after, actor]) => ({
        activity_type: "push",
        actor,
        after,
      }))
    )
  }
  return Response.json({ message: "Not Found" }, { status: 404 })
})

// Effect's fetch client keeps the first `fetch` it sees.
beforeAll(() => {
  vi.stubGlobal("fetch", github)
})

afterAll(() => {
  vi.unstubAllGlobals()
  return disposeAppRuntime()
})

const relayId = "0123456789ab"
const first = "a".repeat(12)
const second = "b".repeat(12)
// Apart from the others, whose deployments a test may leave running.
const third = "c".repeat(12)
const fourth = "d".repeat(12)
const fifth = "e".repeat(12)
const seventh = "7".repeat(12)
const eighth = "8".repeat(12)
const ninth = "9".repeat(12)
const tenth = "f".repeat(12)

function relayApp(id: string) {
  const deployment = relay.deployments.get(id)
  const now = new Date().toISOString()
  return {
    connectedDatabaseIds: [],
    containers: [],
    dataDirectory: `/srv/kiln/apps/${id}`,
    deployment: deployment
      ? {
          commit: null,
          error: null,
          finishedAt: deployment.state === "running" ? null : now,
          id: deployment.id,
          rolling: null,
          sourceType: "image",
          startedAt: now,
          state: deployment.state,
        }
      : null,
    hostname: `app-${id.slice(0, 8)}`,
    id,
    network: `kiln-app-${id.slice(0, 8)}`,
    observedState: "running",
    savedDatabaseIds: [],
    status: "Running",
  }
}

const Lanes = Layer.unwrap(
  Effect.promise(() => import("@/lib/app-deployments.server")).pipe(
    Effect.map(({ deployAppOperation }) =>
      testOperationsEngine(deployAppOperation.layer)
    )
  )
).pipe(Layer.provideMerge(TestDatabase))

const seedApp = (appId: string) =>
  Effect.gen(function* () {
    yield* createAppRecordEffect({
      appId,
      createdBy: "owner",
      name: `app-${appId.slice(0, 4)}`,
      relayId,
    })
    yield* updateAppConfigEffect(relayId, appId, (config) => ({
      ...config,
      image: "ghcr.io/kiln-site/marketing:latest",
      sourceType: "image",
    }))
  })

const ask = (
  appId: string,
  trigger: "manual" | "update" = "manual",
  userId: string | null = null,
  brick = false
) =>
  Effect.promise(() => import("@/lib/app-deployments.server")).pipe(
    Effect.flatMap(({ askAppDeploymentEffect }) =>
      askAppDeploymentEffect({
        appId,
        ...(brick && { brick: true }),
        relayId,
        trigger,
        userId,
      })
    )
  )
const deploy = (appId: string) => ask(appId)

// Until the deployment operation `id` has ended, however it went.
const ended = (id: string) =>
  Effect.suspend(() => loadOperation(id)).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("100 millis"),
      until: (found) =>
        found !== null &&
        found.state !== "running" &&
        found.state !== "waiting",
    }),
    Effect.timeout("20 seconds")
  )

// The app's newest deployment of a branch head, skipped ones included,
// once the one of `sha` has ended.
const settled = (appId: string, sha: string) =>
  latestAppDeploymentsEffect(appId).pipe(
    Effect.map(({ head }) => head),
    Effect.repeat({
      schedule: Schedule.spaced("100 millis"),
      until: (latest) =>
        latest?.commitSha === sha && latest.status !== "running",
    }),
    Effect.map((latest) => latest!),
    Effect.timeout("20 seconds")
  )

const connectionId = "11111111-1111-4111-8111-111111111111"
const insertGitHubConnection = Effect.suspend(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  return insertRows("github_connection", {
    id: connectionId,
    owner_user_id: "owner",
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
    repository_selection: "selected",
    suspended: false,
    // Turned on below, after the accounts alone are checked.
    trust_maintainers: false,
    created_at: 0,
    updated_at: 0,
  })
})

const sentTo = (appId: string) =>
  relay.sent.filter((sent) => sent === appId).length

const until = (done: () => boolean) =>
  Effect.sync(done).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("100 millis"),
      until: (finished) => finished,
    }),
    Effect.timeout("20 seconds")
  )

// An App that follows the Kiln file in `octo/site`, whose source trusts
// account 1. Its owner owns the App; whether they made its Relay too says
// whether they may configure Apps there, which owning one doesn't give.
const seedFollowed = (followed: string, relayCreator: boolean) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.count = 0
    relay.deployments.clear()
    relay.journal.clear()
    relay.refusesRoutes = false
    relay.refusesVolumes = false
    relay.routes.clear()
    relay.sent.length = 0
    pushedBy.clear()
    kilnFiles.clear()
    yield* insertUser("owner", { emailVerifiedAt: new Date(0) })
    yield* insertRelay(relayId, relayCreator ? { created_by: "owner" } : {})
    yield* insertRows("relay_database_connection_import", {
      acknowledged_at: 0,
      configs_cleared_at: 0,
      relay_id: relayId,
    })
    yield* insertGitHubConnection
    yield* insertRows("source_trusted_account", {
      account_id: "1",
      added_by: "owner",
      connection_id: connectionId,
      created_at: 0,
      login: "trusted",
      provider: "github",
    })
    yield* createAppRecordEffect({
      appId: followed,
      createdBy: "owner",
      deploys: { sourceType: "github" },
      kilnFile: {
        commit: "",
        environment: [],
        holds: [],
        limits: {},
        mounts: [],
        path: "kiln.yaml",
        ports: [],
        primary: false,
      },
      name: "followed",
      relayId,
    })
    yield* saveAppGitHubSourceEffect({
      appId: followed,
      autoDeploy: true,
      branch: "main",
      build: "dockerfile",
      connectionId,
      createdBy: "owner",
      path: "Dockerfile",
      repository: "octo/site",
      repositoryId,
    })
  })

const kilnFile = (level: string) =>
  [
    "format: kiln.file/v1",
    "build: { type: dockerfile, path: Dockerfile }",
    `environment: { LEVEL: ${level} }`,
  ].join("\n")

const shas = (...digits: Array<string>) =>
  digits.map((digit) => digit.repeat(40)) as [
    string,
    string,
    string,
    string,
    string,
  ]

const trustedActor = { id: "1", login: "trusted" }

const pushFollowed = (sha: string, actor: { id: string; login: string }) =>
  Effect.promise(() => import("@/lib/app-deployments.server")).pipe(
    Effect.flatMap(({ deployPushedAppsEffect }) =>
      deployPushedAppsEffect({
        actor,
        branch: "main",
        commitSha: sha,
        connectionId,
        repositoryId,
      })
    )
  )

// What the followed App has saved: its variables, and the commit they were
// last made from.
const savedFollowed = (followed: string) =>
  loadAppConfigEffect(relayId, followed).pipe(
    Effect.map((app) => ({
      commit: app?.kilnFile?.commit,
      environment: app?.config.environment,
    }))
  )

// Its Relay says the build it has ended.
const finishFollowed = (followed: string) =>
  Effect.sync(() => {
    relay.deployments.set(followed, {
      ...relay.deployments.get(followed)!,
      state: "succeeded",
    })
  })

describeMysql("App deployments", () => {
  layer(Lanes)((it) => {
    it.effect(
      "deploy one at a time per app, the next once the running one ends",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.count = 0
          relay.deployments.clear()
          relay.journal.clear()
          relay.sent.length = 0
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          // Its Relay already has the apps' database connections.
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* seedApp(first)
          yield* seedApp(second)

          yield* deploy(first)
          yield* until(() => sentTo(first) === 1)

          // Two more asks of the same app wait their turn as one; another
          // app's goes ahead meanwhile.
          yield* deploy(first)
          yield* deploy(first)
          yield* deploy(second)
          yield* until(() => sentTo(second) === 1)
          yield* Effect.sleep("3 seconds")
          assert.strictEqual(sentTo(first), 1)

          // The build ends: it's recorded, and the next deploys.
          relay.deployments.set(first, {
            ...relay.deployments.get(first)!,
            state: "succeeded",
          })
          yield* until(() => sentTo(first) === 2)
          yield* Effect.sleep("3 seconds")
          assert.strictEqual(sentTo(first), 2)
          const history = yield* latestAppDeploymentsEffect(first)
          assert.strictEqual(
            history.succeeded?.relayDeploymentId,
            "deployment-1"
          )
        }).pipe(TestClock.withLive),
      60_000
    )

    // A revision of its Brick is already written into its configuration
    // when its deployment is asked for. Joined to a deployment that waits,
    // it still deploys that configuration: taken for an image update, with
    // no newer image on offer, it would deploy nothing.
    it.effect(
      "deploy a Brick's revision that joined a deployment already waiting",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.count = 0
          relay.deployments.clear()
          relay.journal.clear()
          relay.sent.length = 0
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* seedApp(eighth)

          yield* deploy(eighth)
          yield* until(() => sentTo(eighth) === 1)
          // An image update waits behind it, and Kiln's own install of a
          // revision joins that. So does a deploy, and then another image
          // update: whatever joins, the revision is still to deploy.
          yield* ask(eighth, "update")
          yield* ask(eighth, "update", null, true)
          yield* ask(eighth, "manual")
          yield* ask(eighth, "update")

          relay.deployments.set(eighth, {
            ...relay.deployments.get(eighth)!,
            state: "succeeded",
          })
          yield* until(() => sentTo(eighth) === 2)
        }).pipe(TestClock.withLive),
      60_000
    )

    // A revision Kiln installs on its own deploys whatever the Brick
    // made, not only an image.
    it.effect(
      "deploy a Brick's revision Kiln took on its own, for an App that runs the file its Brick carries",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.count = 0
          relay.deployments.clear()
          relay.journal.clear()
          relay.sent.length = 0
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* createAppRecordEffect({
            appId: ninth,
            brick: {
              answers: {},
              environment: [],
              name: "Monitor",
              revision: 2,
              source: "https://bricks.test/monitor.yml",
              volumes: [],
              written: true,
            },
            createdBy: "owner",
            deploys: {
              compose: "services:\n  hub:\n    image: monitor:2\n",
              sourceType: "compose",
            },
            name: "Monitor",
            relayId,
          })

          yield* ask(ninth, "update", null, true)
          yield* until(() => sentTo(ninth) === 1)
        }).pipe(TestClock.withLive),
      60_000
    )

    // Deploy on push hands an App to whoever can push to its branch, so a
    // source that trusts some accounts deploys only what they pushed: as a
    // webhook names them, or as GitHub says when a poll finds the commit.
    it.effect(
      "deploy a push only from an account its source trusts",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.deployments.clear()
          relay.sent.length = 0
          pushedBy.clear()
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* insertGitHubConnection
          yield* insertRows("source_trusted_account", {
            account_id: "1",
            added_by: "owner",
            connection_id: connectionId,
            created_at: 0,
            login: "trusted",
            provider: "github",
          })
          yield* createAppRecordEffect({
            appId: tenth,
            createdBy: "owner",
            name: "site",
            relayId,
          })
          yield* updateAppConfigEffect(relayId, tenth, (config) => ({
            ...config,
            sourceType: "github",
          }))
          yield* saveAppGitHubSourceEffect({
            appId: tenth,
            autoDeploy: true,
            branch: "main",
            build: "dockerfile",
            connectionId,
            createdBy: "owner",
            path: "Dockerfile",
            repository: "octo/site",
            repositoryId,
          })
          const { askAppDeploymentEffect, deployPushedAppsEffect } =
            yield* Effect.promise(() => import("@/lib/app-deployments.server"))
          const push = (sha: string, actor: { id: string; login: string }) =>
            deployPushedAppsEffect({
              actor,
              branch: "main",
              commitSha: sha,
              connectionId,
              repositoryId,
            })

          yield* push("1".repeat(40), { id: "2", login: "mallory" })
          const skipped = yield* settled(tenth, "1".repeat(40))
          assert.strictEqual(skipped.status, "skipped")
          assert.match(skipped.error ?? "", /mallory/u)
          assert.strictEqual(sentTo(tenth), 0)

          yield* push("2".repeat(40), { id: "1", login: "trusted" })
          yield* until(() => sentTo(tenth) === 1)
          relay.deployments.set(tenth, {
            ...relay.deployments.get(tenth)!,
            state: "succeeded",
          })
          yield* settled(tenth, "2".repeat(40))

          // A poll names no one, so GitHub says who pushed.
          pushedBy.set("3".repeat(40), { id: 2, login: "mallory" })
          yield* askAppDeploymentEffect({
            appId: tenth,
            commit: { sha: "3".repeat(40), source: `${repositoryId}/main` },
            relayId,
            trigger: "poll",
          })
          const polled = yield* settled(tenth, "3".repeat(40))
          assert.strictEqual(polled.status, "skipped")
          assert.strictEqual(sentTo(tenth), 1)

          // Trusting maintainers trusts a repository maintainer, not a writer.
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `UPDATE \`${databaseTableName("github_connection")}\` SET trust_maintainers = 1`
          )
          yield* push("4".repeat(40), { id: "2", login: "mallory" })
          assert.strictEqual(
            (yield* settled(tenth, "4".repeat(40))).status,
            "skipped"
          )
          // A maintainer's login, pushed by another account, isn't theirs.
          yield* push("6".repeat(40), { id: "9", login: "keeper" })
          assert.strictEqual(
            (yield* settled(tenth, "6".repeat(40))).status,
            "skipped"
          )
          // The maintainer, renamed since, pushes the skipped head again.
          yield* push("6".repeat(40), { id: "3", login: "old-keeper" })
          yield* until(() => sentTo(tenth) === 2)
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect(
      "apply a followed Kiln file only from a push its source trusts",
      () =>
        Effect.gen(function* () {
          // Its owner may configure Apps on its Relay, as its creator.
          const followed = "6".repeat(12)
          yield* seedFollowed(followed, true)
          const [untrusted, trusted, broken] = shas("1", "2", "3")
          kilnFiles.set(untrusted, kilnFile("theirs"))
          kilnFiles.set(trusted, kilnFile("ours"))
          kilnFiles.set(broken, `${kilnFile("broken")}\nsetings: {}`)

          // Whoever its source doesn't trust changes no setting either.
          yield* pushFollowed(untrusted, { id: "2", login: "mallory" })
          assert.strictEqual(
            (yield* settled(followed, untrusted)).status,
            "skipped"
          )
          assert.deepStrictEqual(yield* savedFollowed(followed), {
            commit: "",
            environment: "",
          })
          assert.strictEqual(sentTo(followed), 0)

          // A trusted push's file is the App's before it is sent.
          yield* pushFollowed(trusted, trustedActor)
          yield* until(() => sentTo(followed) === 1)
          assert.deepStrictEqual(yield* savedFollowed(followed), {
            commit: trusted,
            environment: "LEVEL=ours\n",
          })
          yield* finishFollowed(followed)
          yield* settled(followed, trusted)

          // A file that can't be read fails its commit, and nothing changes.
          yield* pushFollowed(broken, trustedActor)
          const failed = yield* settled(followed, broken)
          assert.strictEqual(failed.status, "failed")
          assert.match(failed.error ?? "", /kiln\.yaml.*setings/u)
          assert.deepStrictEqual(yield* savedFollowed(followed), {
            commit: trusted,
            environment: "LEVEL=ours\n",
          })
          assert.strictEqual(sentTo(followed), 1)
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect(
      "apply a followed Kiln file only as far as its App's owner may",
      () =>
        Effect.gen(function* () {
          // Its owner owns the App and nothing of its Relay.
          const followed = "5".repeat(12)
          yield* seedFollowed(followed, false)
          const [plain, limited, routed] = shas("1", "2", "3")
          kilnFiles.set(plain, kilnFile("ours"))
          kilnFiles.set(
            limited,
            `${kilnFile("more")}\nlimits: { memory: 512M }`
          )
          kilnFiles.set(
            routed,
            `${kilnFile("more")}\nroutes: [{ hostname: file.example.test, targetPort: 3000 }]`
          )

          // Owning an App isn't configuring it.
          yield* pushFollowed(plain, trustedActor)
          const unconfigured = yield* settled(followed, plain)
          assert.strictEqual(unconfigured.status, "failed")
          assert.match(unconfigured.error ?? "", /may not configure/u)
          assert.deepStrictEqual(yield* savedFollowed(followed), {
            commit: "",
            environment: "",
          })

          // Configuring it isn't setting its limits.
          yield* insertGrant({
            id: "grant-manage",
            relayId,
            resourceId: relayId,
            resourceType: "relay",
            userId: "owner",
          })
          yield* insertRows("access_selection", {
            access_id: "grant-manage",
            selection_key: "app.manage",
            selection_kind: "permission",
          })
          yield* pushFollowed(limited, trustedActor)
          const unlimited = yield* settled(followed, limited)
          assert.strictEqual(unlimited.status, "failed")
          assert.match(unlimited.error ?? "", /sets limits/u)
          assert.deepStrictEqual(yield* savedFollowed(followed), {
            commit: "",
            environment: "",
          })
          // Nor saving a route for it.
          yield* pushFollowed(routed, trustedActor)
          const unrouted = yield* settled(followed, routed)
          assert.strictEqual(unrouted.status, "failed")
          assert.match(unrouted.error ?? "", /routes/u)
          assert.deepStrictEqual(relay.routes.get(followed) ?? [], [])
          assert.strictEqual(sentTo(followed), 0)

          // What it may change, it changes.
          yield* pushFollowed(plain, trustedActor)
          yield* until(() => sentTo(followed) === 1)
          assert.deepStrictEqual(yield* savedFollowed(followed), {
            commit: plain,
            environment: "LEVEL=ours\n",
          })
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect(
      "take away only the routes a followed Kiln file set, whatever failed in between",
      () =>
        Effect.gen(function* () {
          const followed = "3".repeat(12)
          yield* seedFollowed(followed, true)
          const [adds, again, drops] = shas("1", "2", "3")
          const served = () =>
            (relay.routes.get(followed) ?? []).map(
              (route) => `${route.hostname}${route.kilnFile ? " (file)" : ""}`
            )
          const own = (hostname: string) => ({
            hostname,
            httpsRedirect: true,
            name: "",
            path: null,
            redirect: null,
            service: "app",
            stripPrefix: true,
            targetPort: 3000,
            www: "none",
          })
          // Each names its routes and mounts a volume, which is what the
          // Relay is away for below.
          const naming = (...hostnames: Array<string>) =>
            [
              "format: kiln.file/v1",
              "build: { type: dockerfile, path: Dockerfile }",
              "mounts: [{ path: /data, volume: data }]",
              `routes: [${hostnames
                .map((hostname) => `{ hostname: ${hostname}, targetPort: 3000 }`)
                .join(", ")}]`,
            ].join("\n")
          // A route its owner added themselves.
          relay.routes.set(followed, [own("mine.example.test")])
          kilnFiles.set(adds, naming("file.example.test", "late.example.test"))
          kilnFiles.set(again, naming("file.example.test"))
          kilnFiles.set(drops, naming())

          // Its Relay turns the routes away: nothing is saved, and no
          // route is the file's.
          relay.refusesRoutes = true
          yield* pushFollowed(adds, trustedActor)
          assert.strictEqual((yield* settled(followed, adds)).status, "failed")
          assert.deepStrictEqual(served(), ["mine.example.test"])
          // Its owner adds one of them by hand meanwhile: theirs.
          relay.routes.set(followed, [
            own("mine.example.test"),
            own("late.example.test"),
          ])

          // The routes are saved, and then its Relay is away for the
          // configuration that mounts the folder: the deployment fails,
          // with the route it added marked the file's.
          relay.refusesRoutes = false
          relay.refusesVolumes = true
          yield* pushFollowed(again, trustedActor)
          assert.strictEqual((yield* settled(followed, again)).status, "failed")
          assert.sameMembers(served(), [
            "mine.example.test",
            "late.example.test",
            "file.example.test (file)",
          ])
          assert.strictEqual(sentTo(followed), 0)

          // The next commit names no domain: the file's goes, and both of
          // its owner's stand, the one it once tried to add among them.
          relay.refusesVolumes = false
          yield* pushFollowed(drops, trustedActor)
          yield* until(() => sentTo(followed) === 1)
          assert.sameMembers(served(), [
            "mine.example.test",
            "late.example.test",
          ])
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect(
      "keep nothing of a Kiln file that the App couldn't read back",
      () =>
        Effect.gen(function* () {
          const followed = "2".repeat(12)
          yield* seedFollowed(followed, true)
          const record = (yield* loadAppConfigEffect(relayId, followed))!
            .kilnFile!
          // More variables than the record of them holds: written, the App
          // could be read by nothing, not even to stop following.
          const refused = yield* Effect.flip(
            changeAppEffect(relayId, followed, ({ brick, config }) =>
              Effect.succeed({
                brick,
                config,
                kilnFile: {
                  ...record,
                  environment: Array.from(
                    { length: 1_025 },
                    (_, index) => `V${index}`
                  ),
                },
              })
            )
          )
          assert.include(
            String((refused as Error).message),
            "more than an App can keep track of"
          )
          assert.deepStrictEqual(
            (yield* loadAppConfigEffect(relayId, followed))?.kilnFile,
            record
          )
        })
    )

    it.effect(
      "join a deployment waiting from before an App began or stopped following its Kiln file",
      () =>
        Effect.gen(function* () {
          const followed = "4".repeat(12)
          yield* seedFollowed(followed, true)
          const [one, two, three, four, five] = shas("1", "2", "3", "4", "5")
          for (const sha of [one, two, three, four, five]) {
            kilnFiles.set(sha, kilnFile(`at-${sha[0]}`))
          }
          const follow = (kilnFile: AppKilnFile | null) =>
            changeAppEffect(relayId, followed, ({ brick, config }) =>
              Effect.succeed({ brick, config, kilnFile })
            )
          const record = (yield* loadAppConfigEffect(relayId, followed))!
            .kilnFile!

          // One deploys, holding its configuration, and another waits
          // behind it holding the same.
          yield* pushFollowed(one, trustedActor)
          yield* until(() => sentTo(followed) === 1)
          yield* pushFollowed(two, trustedActor)
          // It stops following: what's asked next joins the one waiting,
          // which holds more than it needs and deploys all the same.
          yield* follow(null)
          yield* pushFollowed(three, trustedActor)
          yield* finishFollowed(followed)
          yield* until(() => sentTo(followed) === 2)
          assert.strictEqual(
            (yield* savedFollowed(followed)).environment,
            "LEVEL=at-1\n"
          )
          // One waits that holds only its deployment, and the App starts
          // following again: what's asked next joins it, and it deploys
          // nothing of a file it holds too little to apply.
          yield* pushFollowed(four, trustedActor)
          yield* follow(record)
          yield* pushFollowed(five, trustedActor)
          yield* finishFollowed(followed)
          const refused = yield* settled(followed, five)
          assert.strictEqual(refused.status, "failed")
          assert.match(refused.error ?? "", /started following/u)
          assert.strictEqual(sentTo(followed), 2)
          assert.strictEqual(
            (yield* savedFollowed(followed)).environment,
            "LEVEL=at-1\n"
          )
        }).pipe(TestClock.withLive),
      90_000
    )

    it.effect(
      "send an App's secrets to its Relay without keeping them in the operation",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.configs.length = 0
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* seedApp(fourth)
          const secret = "DATABASE_PASSWORD=never-kept-in-the-clear"
          yield* updateAppConfigEffect(relayId, fourth, (config) => ({
            ...config,
            environment: secret,
          }))

          yield* deploy(fourth)
          yield* until(() => sentTo(fourth) === 1)
          assert.strictEqual(relay.configs.at(-1)?.environment, secret)

          // Nothing the operation stored holds it.
          const sql = yield* SqlClient.SqlClient
          for (const table of ["messages", "replies"]) {
            const rows =
              yield* sql`SELECT * FROM ${sql(`${operationsTablePrefix()}_${table}`)}`
            assert.isFalse(JSON.stringify(rows).includes("never-kept"), table)
          }
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect(
      "refuse a person's ask once they may no longer manage the app",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.sent.length = 0
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* seedApp(fifth)

          // Asked by someone whose account is gone when its turn comes.
          yield* ask(fifth, "manual", "removed-person")
          const refused = yield* Effect.suspend(() =>
            latestAppDeploymentsEffect(fifth)
          ).pipe(
            Effect.map(({ latest }) => latest),
            Effect.repeat({
              schedule: Schedule.spaced("100 millis"),
              until: (latest) => latest !== null,
            }),
            Effect.timeout("20 seconds")
          )
          assert.strictEqual(refused?.status, "failed")
          assert.strictEqual(refused?.triggeredBy, "removed-person")
          assert.strictEqual(sentTo(fifth), 0)
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect(
      "wait for a deployment from before deployments queued to end, then deploy",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.sent.length = 0
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* seedApp(seventh)
          // Running as Hearth upgraded, with no operation holding it.
          yield* insertAppDeploymentEffect({
            appId: seventh,
            branch: null,
            commitAuthor: null,
            commitMessage: null,
            commitSha: null,
            error: null,
            finishedAt: null,
            id: "11111111-2222-4333-8444-555555555555",
            imageDigest: null,
            relayDeploymentId: "20261031090000",
            relayId,
            repository: null,
            rolling: null,
            sourceType: "image",
            startedAt: new Date().toISOString(),
            status: "running",
            trigger: "manual",
            triggeredBy: null,
          })

          // Asked meanwhile, it waits rather than meet the build running.
          const id = yield* ask(seventh)
          yield* Effect.sleep("500 millis")
          assert.strictEqual((yield* loadOperation(id))?.state, "waiting")
          assert.strictEqual(sentTo(seventh), 0)

          // Settled, as the minute sweep does, it deploys.
          yield* finishAppDeploymentEffect(
            "11111111-2222-4333-8444-555555555555",
            {
              error: null,
              finishedAt: new Date().toISOString(),
              rolling: null,
              status: "succeeded",
            }
          )
          yield* readmitWaitingOperations
          yield* until(() => sentTo(seventh) === 1)
        }).pipe(TestClock.withLive),
      60_000
    )

    it.effect("end a deploy queued for a Relay that's gone", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const { askAppDeploymentEffect } = yield* Effect.promise(
          () => import("@/lib/app-deployments.server")
        )
        const id = yield* askAppDeploymentEffect({
          appId: "8".repeat(12),
          relayId: "z".repeat(43),
          trigger: "manual",
        })
        yield* ended(id)
        assert.strictEqual((yield* loadOperation(id))?.state, "succeeded")
      }).pipe(TestClock.withLive)
    )

    it.effect(
      "deploy nothing of an app being deleted, and what's asked after it as usual",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          relay.count = 0
          relay.deployments.clear()
          relay.journal.clear()
          relay.sent.length = 0
          yield* insertRelay(relayId)
          yield* insertUser("owner")
          yield* insertRows("relay_database_connection_import", {
            acknowledged_at: 0,
            configs_cleared_at: 0,
            relay_id: relayId,
          })
          yield* seedApp(third)
          yield* insertRows("resource_deletion", {
            actor: "{}",
            created_at: 0,
            final_backup: 0,
            id: "11111111-1111-4111-8111-111111111111",
            relay_id: relayId,
            requested_by: "owner",
            resource_id: third,
            resource_kind: "app",
            status: "pending",
            updated_at: 0,
          })

          // Being deleted: nothing deploys.
          yield* ended(yield* ask(third, "update"))
          assert.isNull((yield* latestAppDeploymentsEffect(third)).latest)

          // The deletion was cancelled: what's asked next deploys as usual.
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE ${sql(databaseTableName("resource_deletion"))} SET status = 'cancelled'`
          yield* ask(third, "manual")
          yield* until(() => sentTo(third) === 1)
        }).pipe(TestClock.withLive),
      60_000
    )

    // An App keeps its 200 newest deployments, but never loses the latest
    // that succeeded, which says what it runs: pushes skipped since, however
    // many, don't push it out.
    it.effect("keep an App's latest success past every skipped push", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRelay(relayId)
        yield* insertUser("owner")
        yield* seedApp(first)
        const record = (index: number, status: "skipped" | "succeeded") => ({
          appId: first,
          branch: "main",
          commitAuthor: null,
          commitMessage: null,
          commitSha: index.toString(16).padStart(40, "0"),
          error: null,
          finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
          id: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
          imageDigest: null,
          relayDeploymentId: null,
          relayId,
          repository: "octo/site",
          rolling: null,
          sourceType: "github" as const,
          startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
          status,
          trigger: "push" as const,
          triggeredBy: null,
        })

        yield* insertAppDeploymentEffect(record(0, "succeeded"))
        for (let index = 1; index <= 200; index++) {
          yield* insertAppDeploymentEffect(record(index, "skipped"))
        }

        const { latest, succeeded } = yield* latestAppDeploymentsEffect(first)
        assert.strictEqual(
          succeeded?.commitSha,
          record(0, "succeeded").commitSha
        )
        // Nothing skipped reached the Relay, so the success is still the
        // latest deployment, which update checks compare with.
        assert.strictEqual(latest?.commitSha, record(0, "succeeded").commitSha)
      })
    )

    it.effect("won't read a deployment's log as another app's", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRelay(relayId)
        yield* insertUser("owner", { role: "admin" })
        yield* insertUser("outsider")
        yield* seedApp(first)
        yield* seedApp(second)
        const id = "22222222-3333-4444-8555-666666666666"
        yield* insertAppDeploymentEffect({
          appId: second,
          branch: null,
          commitAuthor: null,
          commitMessage: null,
          commitSha: null,
          error: null,
          finishedAt: new Date().toISOString(),
          id,
          imageDigest: null,
          relayDeploymentId: "20261031090000",
          relayId,
          repository: null,
          rolling: null,
          sourceType: "image",
          startedAt: new Date().toISOString(),
          status: "succeeded",
          trigger: "manual",
          triggeredBy: null,
        })

        const { getDeploymentLogHandler } = yield* Effect.promise(
          () => import("@/server/app-deployments.server")
        )
        const refusal = (userId: string, role: string, appId: string) =>
          Effect.promise(() =>
            getDeploymentLogHandler(
              {
                emailVerifiedAt: new Date().toISOString(),
                id: userId,
                role,
              } as AuthenticatedUser,
              { deploymentId: id, instance: { id: appId, kind: "app" } }
            ).then(
              () => null,
              (error: Error) => error.message
            )
          )

        assert.strictEqual(
          yield* refusal("owner", "admin", first),
          "Deployment not found"
        )
        // Someone who can't read the app learns nothing of which it is.
        const outsider = yield* refusal("outsider", "user", second)
        assert.isString(outsider)
        assert.notStrictEqual(outsider, "Deployment not found")
        assert.notStrictEqual(outsider, "Your account cannot access resources")
        assert.strictEqual(yield* refusal("outsider", "user", first), outsider)
      })
    )
  })
})

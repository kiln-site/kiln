import { generateKeyPairSync } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect, Layer, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, beforeAll, vi } from "vite-plus/test"

import {
  latestAppDeploymentsEffect,
  saveAppGitHubSourceEffect,
} from "@/effect/app-deployments"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import { betterAuthSecrets } from "@/lib/environment"
import { testOperationsEngine } from "@/operations/test/engine"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, insertUser } from "@/test/seed"

import { encryptWithKeyring } from "../../keyring.mjs"

// The Relay, which keeps each App it was asked to deploy.
const relay = vi.hoisted(() => ({ deployed: [] as Array<unknown> }))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnected: () => true,
  relayJournal: async () => ({ clientId: "hearth-one", journalId: "one" }),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { id?: string }
  ) => {
    if (operation === "instance.deploy") relay.deployed.push(payload.id)
    return operation === "app.list" ? [] : {}
  },
}))
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

const sha = "1".repeat(40)
// GitHub, where account 2 is mallory, who may write to the repository.
const github: Record<string, unknown> = {
  "/app/installations/777/access_tokens": {
    expires_at: "2099-01-01T00:00:00.000Z",
    token: "installation-token",
  },
  [`/repos/octo/site/commits/${sha}`]: {
    author: null,
    commit: { author: { name: "Someone" }, message: "Change" },
    sha,
  },
  "/repos/octo/site/collaborators/mallory/permission": {
    role_name: "write",
    user: { id: 2 },
  },
  "/user/2": { id: 2, login: "mallory", type: "User" },
}

// Effect's fetch client keeps the first `fetch` it sees.
beforeAll(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const answer = github[url.pathname]
    return answer
      ? Response.json(answer)
      : Response.json({ message: "Not Found" }, { status: 404 })
  })
})
afterAll(() => {
  vi.unstubAllGlobals()
  return disposeAppRuntime()
})

const relayId = "0123456789ab"
const appId = "a".repeat(12)
const connectionId = "11111111-1111-4111-8111-111111111111"
const repositoryId = 99

const Lanes = Layer.unwrap(
  Effect.promise(() => import("@/lib/app-deployments.server")).pipe(
    Effect.map(({ deployAppOperation }) =>
      testOperationsEngine(deployAppOperation.layer)
    )
  )
).pipe(Layer.provideMerge(TestDatabase))

// An App that deploys pushes to `octo/site`, whose source trusts account 1
// and the repository's maintainers.
const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId)
  yield* insertUser("owner")
  yield* insertRows("relay_database_connection_import", {
    acknowledged_at: 0,
    configs_cleared_at: 0,
    relay_id: relayId,
  })
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  yield* insertRows("github_connection", {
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
    trust_maintainers: true,
    created_at: 0,
    updated_at: 0,
  })
  yield* insertRows("source_trusted_account", {
    account_id: "1",
    added_by: "owner",
    connection_id: connectionId,
    created_at: 0,
    login: "trusted",
    provider: "github",
  })
  yield* createAppRecordEffect({
    appId,
    createdBy: "owner",
    deploys: { sourceType: "github" },
    name: "site",
    relayId,
  })
  yield* saveAppGitHubSourceEffect({
    appId,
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

describeMysql("Deploy on push", () => {
  layer(Lanes)((it) => {
    // It hands an App and its secrets to whoever can push to its branch, so
    // a source that trusts some accounts deploys only what they pushed.
    it.effect(
      "never deploys a push from an account its source doesn't trust",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { deployPushedAppsEffect } = yield* Effect.promise(
            () => import("@/lib/app-deployments.server")
          )

          yield* deployPushedAppsEffect({
            // Named as the account it trusts is, which counts for nothing.
            actor: { id: "2", login: "trusted" },
            branch: "main",
            commitSha: sha,
            connectionId,
            repositoryId,
          })
          const { head } = yield* latestAppDeploymentsEffect(appId).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("50 millis"),
              until: ({ head }) => head !== null && head.status !== "running",
            }),
            Effect.timeout("60 seconds")
          )

          assert.strictEqual(head?.commitSha, sha)
          assert.strictEqual(head?.status, "skipped")
          assert.deepStrictEqual(relay.deployed, [])
        }).pipe(TestClock.withLive)
    )
  })
})

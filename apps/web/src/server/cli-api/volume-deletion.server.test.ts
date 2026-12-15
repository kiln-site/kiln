import { assert, layer } from "@effect/vitest"
import { defaultAppConfig } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import { betterAuthSecrets } from "@/lib/environment"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql } from "@/test/database"
import {
  appId,
  deletionRelay as relay,
  deletionUntil,
  operationsEnded,
  owner,
  relayId,
  seedApp,
  seedDeletion,
  volumeId,
} from "@/test/resource-deletion"
import { insertRows, selectRows } from "@/test/seed"

import { encryptWithKeyring } from "../../../keyring.mjs"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

// The Relay (test/resource-deletion.ts) and Better Auth's password verifier
// are the fakes.
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  ...(await import("@/test/resource-deletion")).deletionRelayConnection,
}))
vi.mock("@/lib/authorization-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authorization-delivery")>()),
  wakeAuthorizationDelivery: () => undefined,
}))
vi.mock("@/lib/auth", () => ({
  auth: {
    $context: Promise.resolve({
      password: {
        verify: async (input: { hash: string; password: string }) =>
          input.hash === `hashed:${input.password}`,
      },
    }),
  },
}))

afterAll(async () => {
  await Effect.runPromise(
    operationsEnded.pipe(Effect.provide(TestDatabase), Effect.ignore)
  )
  await disposeAppRuntime()
})

const password = "correct horse battery"

// A volume no App names, which the Relay calls cccccccc, beside the
// App's, ffffffff, which its settings name.
const freeId = "c".repeat(40)

// The owner, who may configure and read the Relay, their password, the CLI
// they linked, and the two volumes.
const seed = Effect.gen(function* () {
  yield* seedDeletion
  yield* seedApp([
    { id: volumeId, users: [{ appId, configured: true }] },
    { id: freeId },
  ])
  const database = yield* Database
  yield* database.execute(
    "test.relayRead",
    `INSERT INTO kiln_access_selection (access_id, selection_key, selection_kind)
     SELECT access_id, 'relay.read', 'permission'
       FROM kiln_access_selection WHERE selection_key = 'relay.configure'`,
    []
  )
  const directory = yield* InstanceDirectory
  yield* directory.claim("relay", relayId, relayId)
  yield* insertRows("account", {
    accountId: owner.id,
    createdAt: new Date(0),
    id: "credential",
    password: `hashed:${password}`,
    providerId: "credential",
    updatedAt: new Date(0),
    userId: owner.id,
  })
  return (yield* insertCliCredential(owner.id)).token
})

const remove = (token: string, volume: string, body: Record<string, unknown>) =>
  askCliApi(`/instances/${relayId}/volumes/${volume}`, {
    body,
    method: "DELETE",
    token,
  })

const deletions = selectRows<{ resource_id: string }>("resource_deletion")

const listed = () => relay.volumes.map((volume) => volume.id)

describeMysql("deleting a volume from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "refuses without its name, the account password, or while an App names it",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          for (const [volume, body, status] of [
            [
              "cccccccc",
              { confirmation: "ffffffff", finalBackup: false, password },
              403,
            ],
            [
              "cccccccc",
              { confirmation: "cccccccc", finalBackup: false, password: "no" },
              403,
            ],
            [
              "ffffffff",
              { confirmation: "ffffffff", finalBackup: false, password },
              409,
            ],
          ] as const) {
            const refused = yield* remove(token, volume, body)
            assert.strictEqual(refused.status, status, refused.text)
          }
          assert.deepStrictEqual(listed(), [volumeId, freeId])
          assert.lengthOf(yield* deletions, 0)
        }),
      60_000
    )

    it.effect(
      "names neither where one volume is named for another's ID",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          relay.volumes.push({ id: "d".repeat(40), name: freeId })
          const refused = yield* remove(token, freeId, {
            confirmation: freeId,
            finalBackup: false,
            password,
          })
          assert.strictEqual(refused.status, 400, refused.text)
          assert.lengthOf(listed(), 3)
          assert.lengthOf(yield* deletions, 0)
        }),
      60_000
    )

    it.effect(
      "changes nothing named among an App's volumes while its Relay can't say which it uses",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          const database = yield* Database
          yield* database.execute(
            "test.appConfig",
            `UPDATE kiln_app SET config_ciphertext = ? WHERE app_id = ?`,
            [
              encryptWithKeyring(
                JSON.stringify({ ...defaultAppConfig, image: "nginx" }),
                betterAuthSecrets(),
                "kiln-app-config"
              ),
              appId,
            ]
          )
          yield* database.execute(
            "test.appRead",
            `INSERT INTO kiln_access_selection (access_id, selection_key, selection_kind)
             SELECT access_id, 'app.read', 'permission'
               FROM kiln_access_selection WHERE selection_key = 'relay.configure'`,
            []
          )
          yield* (yield* InstanceDirectory).claim("app", appId, relayId)
          const ask = () =>
            askCliApi(`/instances/${appId}/volumes/cccccccc`, {
              body: { confirmation: "cccccccc", finalBackup: false, password },
              method: "DELETE",
              token,
            })
          relay.volumesReady = false
          const unsure = yield* ask()
          assert.strictEqual(unsure.status, 409, unsure.text)
          // Nor one found among them, which may be stale.
          const found = yield* askCliApi(
            `/instances/${appId}/volumes/ffffffff`,
            {
              body: { confirmation: "ffffffff", finalBackup: false, password },
              method: "DELETE",
              token,
            }
          )
          assert.strictEqual(found.status, 409, found.text)
          assert.include(found.text, "doesn't know yet")
          relay.volumesReady = true
          const missing = yield* ask()
          assert.strictEqual(missing.status, 404, missing.text)
          assert.deepStrictEqual(listed(), [volumeId, freeId])
          assert.lengthOf(yield* deletions, 0)
        }),
      60_000
    )

    it.effect(
      "deletes one named by its name, and only that one",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          const deleted = yield* remove(token, "cccccccc", {
            confirmation: "cccccccc",
            finalBackup: false,
            password,
          })
          assert.strictEqual(deleted.status, 200, deleted.text)
          assert.deepStrictEqual(deleted.body, {
            deleted: true,
            continuing: false,
          })
          yield* deletionUntil(freeId, ["completed"])
          assert.deepStrictEqual(listed(), [volumeId])
        }),
      120_000
    )
  })
})

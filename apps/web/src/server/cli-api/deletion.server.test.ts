import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql } from "@/test/database"
import {
  deletionRelay as relay,
  deletionUntil,
  operationsEnded,
  owner,
  relayId,
  seedDeletion,
  serverId,
} from "@/test/resource-deletion"
import { insertRows, selectRows } from "@/test/seed"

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

// The owner's game server, which the Relay calls Survival, their password,
// and the CLI they linked.
const seed = Effect.gen(function* () {
  yield* seedDeletion
  const directory = yield* InstanceDirectory
  yield* directory.claim("relay", relayId, relayId)
  yield* directory.claim("server", serverId, relayId)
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

const remove = (token: string, body: Record<string, unknown>) =>
  askCliApi(`/instances/${serverId}`, { body, method: "DELETE", token })

const deletions = selectRows<{ backup_id: string | null; status: string }>(
  "resource_deletion"
)

describeMysql("deleting an instance from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "refuses without the server's name and the account password, starting nothing",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          for (const [body, status] of [
            // Asked to back it up first, but not where to.
            [{ confirmation: "Survival", finalBackup: true, password }, 400],
            [
              {
                confirmation: `${relayId}:${serverId}`,
                finalBackup: false,
                password,
              },
              403,
            ],
            [
              { confirmation: "Survival", finalBackup: false, password: "no" },
              403,
            ],
          ] as const) {
            const refused = yield* remove(token, body)
            assert.strictEqual(refused.status, status, refused.text)
          }
          assert.deepStrictEqual(relay.changes, [])
          assert.lengthOf(yield* deletions, 0)
        }),
      60_000
    )

    it.effect(
      "takes a final backup only when asked, with the permission it takes",
      () =>
        Effect.gen(function* () {
          const token = yield* seed
          // The owner may delete the server, but not back it up.
          const database = yield* Database
          yield* database.execute(
            "test.withoutBackup",
            `DELETE FROM kiln_access_selection WHERE selection_key = 'backup.create'`,
            []
          )
          const backedUp = yield* remove(token, {
            confirmation: "Survival",
            finalBackup: true,
            password,
            storageId: null,
          })
          assert.strictEqual(backedUp.status, 403, backedUp.text)
          assert.lengthOf(yield* deletions, 0)

          const deleted = yield* remove(token, {
            confirmation: "Survival",
            finalBackup: false,
            password,
          })
          assert.strictEqual(deleted.status, 200, deleted.text)
          const row = yield* deletionUntil(serverId, ["completed"])
          assert.strictEqual(row?.backup_id, null)
          assert.deepStrictEqual(deleted.body, {
            deleted: true,
            continuing: false,
          })
        }),
      120_000
    )
  })
})

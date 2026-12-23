import { seedPolicy } from "@/migrations/0132_security_policies"
import { randomUUID } from "node:crypto"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql } from "@/test/database"
import {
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

describeMysql("deleting an instance from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "only exempts the creating credential while tagged and still enforces stronger rules",
      () =>
        Effect.gen(function* () {
          const other = yield* seed
          const creator = yield* insertCliCredential(owner.id)
          const db = yield* Database
          yield* db.execute(
            "test.creator",
            "UPDATE kiln_instance_id SET creator_credential_id=? WHERE id=?",
            [creator.id, serverId]
          )
          const tag = (yield* selectRows<{ id: string }>("tag"))[0]!.id
          const addPolicy = (rules: Record<string, unknown>) => {
            const definition = {
              id: randomUUID(),
              revision: 1,
              name: "Cleanup",
              target: "tag",
              subject: tag,
              deletion: "creator",
              move: null,
              access: null,
              preventDelete: false,
              finalBackup: false,
              cliHours: null,
              ...rules,
            }
            return seedPolicy({ ...definition, exclude: [] })
          }
          yield* addPolicy({})
          const request = {
            confirmation: "Survival",
            finalBackup: false,
            password: "",
          }
          assert.strictEqual(
            (yield* remove(creator.token, request)).status,
            403
          )
          yield* insertRows("tag_member", { tag_id: tag, subject_id: serverId })
          assert.strictEqual((yield* remove(other, request)).status, 403)
          assert.strictEqual(
            (yield* remove(creator.token, {
              ...request,
              confirmation: "Other",
            })).status,
            403
          )
          for (const rules of [
            { preventDelete: true },
            { finalBackup: true },
            { deletion: "password" },
            { deletion: "twoFactor" },
          ]) {
            yield* addPolicy({
              target: "all",
              subject: "",
              deletion: null,
              ...rules,
            })
            const result = yield* remove(creator.token, request)
            assert.strictEqual(result.status, 403, result.text)
            yield* db.execute(
              "test.clearRule",
              "DELETE FROM kiln_security_policy WHERE target='all' AND JSON_UNQUOTE(JSON_EXTRACT(definition,'$.name'))='Cleanup'",
              []
            )
          }
          assert.lengthOf(yield* selectRows("resource_deletion"), 0)
          const deleted = yield* remove(creator.token, request)
          assert.strictEqual(deleted.status, 200, deleted.text)
        }).pipe(TestClock.withLive),
      120_000
    )
  })
})

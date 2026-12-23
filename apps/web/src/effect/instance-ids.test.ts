import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { createAppRecordEffect } from "@/effect/managed-apps"
import { databaseTableName } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

const here = "1".repeat(12)
const there = "2".repeat(12)
const app = "a".repeat(12)
const server = "5".repeat(12)

const createApp = (relayId: string) =>
  createAppRecordEffect({
    appId: app,
    createdBy: "user",
    name: "Site",
    relayId,
  })

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(here)
  yield* insertRelay(there)
})

describeMysql("The instance directory", () => {
  layer(TestDatabase)((it) => {
    // A Relay must not be able to pass something off as an instance another
    // Relay runs, whatever its kind.
    it.effect("keeps an ID with the first Relay to hold it", () =>
      Effect.gen(function* () {
        yield* seed
        const directory = yield* InstanceDirectory
        yield* createApp(here)

        const elsewhere = yield* Effect.flip(createApp(there))
        assert.strictEqual(
          (elsewhere as { _tag?: string })._tag,
          "InstanceIdTakenError"
        )
        const asDatabase = yield* Effect.flip(
          directory.claim("database", app, here)
        )
        assert.strictEqual(asDatabase._tag, "InstanceIdTakenError")
        assert.deepStrictEqual(yield* directory.locate(app), {
          id: app,
          kind: "app",
          relayId: here,
        })
        // Everything a Relay reports at once: what another instance holds
        // is refused, and the rest is its own from then on.
        const refused = yield* directory.claimEach("server", [
          { id: app, relayId: there },
          { id: server, relayId: there },
        ])
        assert.deepStrictEqual(refused, [{ id: app, relayId: there }])
        assert.strictEqual((yield* directory.locate(server)).relayId, there)
        assert.deepStrictEqual(
          yield* directory.claimEach("server", [{ id: server, relayId: here }]),
          [{ id: server, relayId: here }]
        )
        // No second App was recorded under it.
        const sql = yield* SqlClient.SqlClient
        const apps = yield* sql<{ relay_id: string }>`
          SELECT relay_id FROM ${sql(databaseTableName("app"))}
           WHERE app_id = ${app}
        `
        assert.deepStrictEqual(
          apps.map((row) => row.relay_id),
          [here]
        )
      })
    )
  })
})

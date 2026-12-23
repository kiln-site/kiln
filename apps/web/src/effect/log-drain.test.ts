import { assert, layer } from "@effect/vitest"
import type { LogDrain } from "@workspace/contracts/log-drain"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"
import { afterEach, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import {
  deleteLogDrainEffect,
  loadLogDrainEffect,
  saveLogDrainEffect,
} from "@/effect/log-drain"
import { databaseTable } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"

const secrets = `1:${"x".repeat(32)}`
vi.stubEnv("BETTER_AUTH_SECRETS", secrets)
afterEach(() => void vi.stubEnv("BETTER_AUTH_SECRETS", secrets))

const drain: LogDrain = {
  destination: {
    auth: { kind: "bearer", token: "drain-token" },
    kind: "loki",
    tenantId: "kiln",
    url: "https://loki.example.com",
  },
  otherContainers: true,
  systemLogs: false,
}

const ciphertext = Effect.fnUntraced(function* () {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { config_ciphertext: string }
  >(
    "test.logDrain.row",
    `SELECT config_ciphertext FROM ${databaseTable("log_drain")}`,
    []
  )
  return rows.map((row) => row.config_ciphertext)
})

describeMysql("the saved log drain", () => {
  layer(TestDatabase)((it) => {
    it.effect("is one row that keeps its credentials encrypted", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        assert.isNull(yield* loadLogDrainEffect())
        yield* saveLogDrainEffect({ ...drain, systemLogs: true })
        yield* saveLogDrainEffect(drain)
        assert.deepStrictEqual(yield* loadLogDrainEffect(), drain)
        const rows = yield* ciphertext()
        assert.strictEqual(rows.length, 1)
        assert.notInclude(rows[0] ?? "", "drain-token")
        yield* deleteLogDrainEffect()
        assert.isNull(yield* loadLogDrainEffect())
      })
    )

    it.effect(
      "follows Hearth's keyring, and says when it can't be opened",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* saveLogDrainEffect(drain)
          const [first] = yield* ciphertext()
          vi.stubEnv("BETTER_AUTH_SECRETS", `2:${"y".repeat(32)},${secrets}`)
          assert.deepStrictEqual(yield* loadLogDrainEffect(), drain)
          assert.notStrictEqual((yield* ciphertext())[0], first)
          // The old secret is no longer needed.
          vi.stubEnv("BETTER_AUTH_SECRETS", `2:${"y".repeat(32)}`)
          assert.deepStrictEqual(yield* loadLogDrainEffect(), drain)
          vi.stubEnv("BETTER_AUTH_SECRETS", `3:${"z".repeat(32)}`)
          const failure = yield* Effect.flip(loadLogDrainEffect())
          assert.strictEqual(failure._tag, "LogDrainUnreadableError")
        })
    )
  })
})

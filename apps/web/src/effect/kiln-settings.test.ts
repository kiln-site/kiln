import { assert, layer } from "@effect/vitest"
import type { RowDataPacket } from "mysql2/promise"
import { Effect, Redacted } from "effect"
import { afterEach, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { saveKilnSetting, startKilnSettings } from "@/effect/kiln-settings"
import { databaseTable } from "@/lib/database-config"
import { emailDeliveryConfig } from "@/lib/environment"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
})

const storedValue = Effect.fnUntraced(function* (name: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { value: string | null }
  >(
    "test.kilnSettings.row",
    `SELECT value FROM ${databaseTable("installation_setting")} WHERE name = ?`,
    [name]
  )
  return rows[0]?.value
})

describeMysql("Kiln's settings", () => {
  layer(TestDatabase)((it) => {
    it.effect("keep a secret encrypted, and read it once Hearth restarts", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("RESEND_API_KEY", "")
        vi.stubEnv("RESEND_FROM_EMAIL", "")
        yield* startKilnSettings()

        yield* saveKilnSetting("RESEND_API_KEY", "re_secret_value")
        yield* saveKilnSetting("RESEND_FROM_EMAIL", "kiln@example.com")
        const stored = yield* storedValue("RESEND_API_KEY")
        assert.isString(stored)
        assert.notInclude(stored, "re_secret_value")

        yield* startKilnSettings()
        const reopened = emailDeliveryConfig()
        assert.strictEqual(
          reopened?.provider === "resend" && Redacted.value(reopened.apiKey),
          "re_secret_value"
        )
      })
    )

    it.effect("keep the SMTP password from another server", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("SMTP_HOST", "")
        vi.stubEnv("SMTP_PASSWORD", "")
        yield* startKilnSettings()
        yield* saveKilnSetting("SMTP_PASSWORD", "for-one")
        yield* saveKilnSetting("SMTP_HOST", "one.example.com")
        assert.isNotNull(yield* storedValue("SMTP_PASSWORD"))
        yield* saveKilnSetting("SMTP_HOST", "two.example.com")
        assert.isNull(yield* storedValue("SMTP_PASSWORD"))
      })
    )
  })
})

import { assert, layer } from "@effect/vitest"
import type { RowDataPacket } from "mysql2/promise"
import { Effect, Redacted } from "effect"
import { afterEach, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import {
  kilnSettingsForRelays,
  reloadKilnSettings,
  saveKilnSetting,
  startKilnSettings,
} from "@/effect/kiln-settings"
import { databaseTable } from "@/lib/database-config"
import {
  cliDefaultAccessDays,
  emailDeliveryConfig,
  parseTrustedOrigins,
} from "@/lib/environment"
import { savedSettings } from "@/lib/settings"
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
    it.effect(
      "come from the table, which the environment only fills once",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          vi.stubEnv("KILN_CLI_DEFAULT_ACCESS_DAYS", "45")
          yield* startKilnSettings()
          assert.strictEqual(cliDefaultAccessDays(), 45)

          // Saved, it's read at once, and the environment no longer counts.
          yield* saveKilnSetting("KILN_CLI_DEFAULT_ACCESS_DAYS", "60")
          assert.strictEqual(cliDefaultAccessDays(), 60)
          vi.stubEnv("KILN_CLI_DEFAULT_ACCESS_DAYS", "10")
          yield* startKilnSettings()
          assert.strictEqual(cliDefaultAccessDays(), 60)

          // Cleared, it stays at its default however Hearth is started.
          yield* saveKilnSetting("KILN_CLI_DEFAULT_ACCESS_DAYS", null)
          yield* startKilnSettings()
          assert.strictEqual(cliDefaultAccessDays(), 30)
        })
    )

    it.effect("keep nothing Hearth couldn't use", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_CLI_DEFAULT_ACCESS_DAYS", "")
        yield* startKilnSettings()

        const refused = yield* Effect.flip(
          saveKilnSetting("KILN_CLI_DEFAULT_ACCESS_DAYS", "1000")
        )
        assert.match(String(refused), /KILN_CLI_DEFAULT_ACCESS_DAYS/u)
        yield* Effect.flip(saveKilnSetting("DB_PASSWORD", "another"))
        yield* Effect.flip(
          saveKilnSetting("RESEND_FROM_EMAIL", "one\nRESEND_API_KEY=two")
        )
        assert.strictEqual(
          yield* storedValue("KILN_CLI_DEFAULT_ACCESS_DAYS"),
          undefined
        )

        // A row that got there some other way doesn't stop Hearth starting.
        const database = yield* Database
        yield* database.execute(
          "test.kilnSettings.unusable",
          `INSERT INTO ${databaseTable("installation_setting")}
             (name, value, updated_at)
           VALUES ('KILN_CLI_DEFAULT_ACCESS_DAYS', 'soon', 0),
                  ('RESEND_API_KEY', 'not-encrypted', 0)`
        )
        yield* startKilnSettings()
        assert.strictEqual(cliDefaultAccessDays(), 30)
        assert.strictEqual(emailDeliveryConfig(), null)
      })
    )

    it.effect("keep a secret encrypted, and read it once Hearth restarts", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("RESEND_API_KEY", "")
        vi.stubEnv("RESEND_FROM_EMAIL", "")
        vi.stubEnv("BETTER_AUTH_TRUSTED_ORIGINS", "")
        yield* startKilnSettings()

        yield* saveKilnSetting("RESEND_API_KEY", "re_secret_value")
        yield* saveKilnSetting("RESEND_FROM_EMAIL", "kiln@example.com")
        yield* saveKilnSetting(
          "BETTER_AUTH_TRUSTED_ORIGINS",
          "https://panel.example.com"
        )
        yield* saveKilnSetting("OTEL_EXPORTER_OTLP_HEADERS", "authorization=x")
        const stored = yield* storedValue("RESEND_API_KEY")
        assert.isString(stored)
        assert.notInclude(stored, "re_secret_value")

        // Email reads its settings as it sends.
        const email = emailDeliveryConfig()
        assert.strictEqual(email?.from, "kiln@example.com")
        assert.strictEqual(
          email?.provider === "resend" && Redacted.value(email.apiKey),
          "re_secret_value"
        )
        // Sign-in reads this as Hearth loads, so the running Hearth keeps
        // what it started with.
        assert.notInclude(parseTrustedOrigins(), "https://panel.example.com")
        // Relays are sent what's saved, a secret as it's read.
        assert.strictEqual(
          kilnSettingsForRelays().OTEL_EXPORTER_OTLP_HEADERS,
          "authorization=x"
        )

        yield* startKilnSettings()
        const reopened = emailDeliveryConfig()
        assert.strictEqual(
          reopened?.provider === "resend" && Redacted.value(reopened.apiKey),
          "re_secret_value"
        )
        assert.include(parseTrustedOrigins(), "https://panel.example.com")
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
        assert.isNull(savedSettings()?.rows.get("SMTP_PASSWORD"))
      })
    )

    it.effect("are read again once an import has replaced the table", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_CLI_DEFAULT_ACCESS_DAYS", "")
        yield* startKilnSettings()
        yield* saveKilnSetting("KILN_CLI_DEFAULT_ACCESS_DAYS", "60")

        const database = yield* Database
        yield* database.execute(
          "test.kilnSettings.import",
          `UPDATE ${databaseTable("installation_setting")} SET value = '7'
            WHERE name = 'KILN_CLI_DEFAULT_ACCESS_DAYS'`
        )
        yield* reloadKilnSettings()
        assert.strictEqual(cliDefaultAccessDays(), 7)
      })
    )

    it.effect(
      "keep Kiln at its address through an import, and never without one",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          vi.stubEnv("KILN_URL", "https://kiln.example.com/")
          yield* startKilnSettings()
          assert.strictEqual(
            yield* storedValue("KILN_URL"),
            "https://kiln.example.com"
          )

          const cleared = yield* Effect.flip(saveKilnSetting("KILN_URL", ""))
          assert.match(String(cleared), /KILN_URL can't be left unset/u)
          const refused = yield* Effect.flip(
            saveKilnSetting("KILN_URL", "https://kiln.example.com/panel")
          )
          assert.match(String(refused), /KILN_URL/u)

          // An export holds the address of the Kiln it was made on.
          const database = yield* Database
          yield* database.execute(
            "test.kilnSettings.importAddress",
            `UPDATE ${databaseTable("installation_setting")}
                SET value = 'https://elsewhere.example.com'
              WHERE name = 'KILN_URL'`
          )
          yield* reloadKilnSettings()
          assert.strictEqual(
            yield* storedValue("KILN_URL"),
            "https://kiln.example.com"
          )
          assert.strictEqual(
            kilnSettingsForRelays().KILN_URL,
            "https://kiln.example.com"
          )
        })
    )
  })
})

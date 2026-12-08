import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { disposeAppRuntime, runAppEffect } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { PlatformRole } from "@/lib/permissions"
import { databaseTable } from "@/lib/database-config"
import { cliDefaultAccessDays, terminalIdleTimeoutMs } from "@/lib/environment"
import {
  applySavedSettings,
  loadSavedSettings,
  savedSettingsError,
} from "@/lib/saved-settings"
import { runOperationPromise } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertUser } from "@/test/seed"

import type { RelaySettingsWrite } from "@workspace/contracts"

import {
  readKilnSettings,
  syncRelaySettings,
  writeKilnSetting,
  type KilnSettingWrite,
} from "./kiln-settings.server"

// Kiln's settings replace its environment variables: only a platform
// administrator changes them, a secret is kept encrypted, Hearth's apply
// in its own process, and a Relay checks its own before they're saved.

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
// As Hearth's container sets it, to be copied in on its first start: set
// before any module takes the container's variables.
vi.hoisted(() => {
  process.env.KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES = "45"
})

const relayId = "1".repeat(12)

// The Relay is the boundary: it takes the settings it's sent, all of them
// at once, unless one can't start it.
const relay = vi.hoisted(() => ({
  sent: [] as Array<{
    settings: Record<string, string>
    hearthUrl: string | null
  }>,
  refuse: null as string | null,
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayConnected: () => true,
  relayConnectionPlatform: () => null,
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: (typeof relay.sent)[number]
  ) => {
    const report = { error: null, settings: [] }
    if (operation === "relay.settings.read") return report
    if (operation !== "relay.settings.write") {
      throw new Error(`Unexpected ${operation}`)
    }
    if (relay.refuse && relay.refuse in payload.settings) {
      throw new Error(`${relay.refuse} can't start this Relay`)
    }
    relay.sent.push(payload)
    return report
  },
}))

const person = (role: PlatformRole): AuthenticatedUser => ({
  email: `${role}@example.test`,
  emailVerified: true,
  id: role,
  isDevelopmentBypass: false,
  name: role,
  role,
  status: "enabled",
  twoFactorEnabled: false,
})

const write = (input: KilnSettingWrite, role: PlatformRole = "admin") =>
  Effect.promise(() =>
    runOperationPromise(writeKilnSetting, input, { user: person(role) }).then(
      (result) => ({ result, refused: null }),
      (cause: unknown) => ({
        refused: cause instanceof Error ? cause.message : String(cause),
        result: null,
      })
    )
  )

const rows = Effect.gen(function* () {
  const database = yield* Database
  return yield* database.queryRows<
    import("mysql2/promise").RowDataPacket & {
      scope: string
      name: string
      value: string
      secret: number
    }
  >(
    "test.kilnSettings",
    `SELECT scope, name, value, secret FROM ${databaseTable("kiln_setting")}
      ORDER BY scope, name`
  )
})

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertUser("admin")
  yield* insertRelay(relayId)
  relay.sent = []
  relay.refuse = null
  applySavedSettings(new Map())
})

afterAll(async () => {
  applySavedSettings(new Map())
  await disposeAppRuntime()
})

describeMysql("Kiln settings", () => {
  layer(TestDatabase)((it) => {
    it.effect("only a platform administrator changes them", () =>
      Effect.gen(function* () {
        yield* seed
        const refused = yield* write(
          {
            name: "KILN_ENABLE_SIGNUPS",
            target: { scope: "hearth" },
            value: "true",
          },
          "user"
        )
        assert.include(refused.refused, "platform administrator")
        assert.lengthOf(yield* rows, 0)
      })
    )

    it.effect("never takes one Kiln needs before it can read them", () =>
      Effect.gen(function* () {
        yield* seed
        for (const name of [
          "DB_HOST",
          "BETTER_AUTH_SECRETS",
          "KILN_ENVIRONMENT",
        ]) {
          const refused = yield* write({
            name,
            target: { scope: "hearth" },
            value: "x",
          })
          assert.isNotNull(refused.refused)
        }
        const refused = yield* write({
          name: "KILN_RELAY_HOST_ACCESS",
          target: { scope: "relays" },
          value: "true",
        })
        assert.isNotNull(refused.refused)
        assert.lengthOf(yield* rows, 0)
      })
    )

    it.effect("keeps a secret encrypted and never shows it", () =>
      Effect.gen(function* () {
        yield* seed
        const saved = yield* write({
          name: "RESEND_API_KEY",
          target: { scope: "hearth" },
          value: "re_secret_value",
        })
        assert.isNull(saved.refused)
        const [row] = yield* rows
        assert.strictEqual(row?.secret, 1)
        assert.notInclude(row?.value ?? "", "re_secret_value")
        const view = yield* Effect.promise(() =>
          runAppEffect("test", readKilnSettings({ scope: "hearth" }))
        )
        const shown = view.settings.find(
          (setting) => setting.name === "RESEND_API_KEY"
        )
        assert.isTrue(shown?.savedSet)
        assert.isNull(shown?.saved)
        assert.isNull(shown?.active)
      })
    )

    it.effect("copies Hearth's environment in only once", () =>
      Effect.gen(function* () {
        yield* seed
        // Its saved address, unlike what it copies in, isn't one it had.
        const database = yield* Database
        yield* database.execute(
          "test.kilnSettings.savedAddress",
          `INSERT INTO ${databaseTable("kiln_setting")}
             (scope, name, value, secret, updated_by, updated_at)
           VALUES ('hearth', 'KILN_URL', 'https://kiln.example.com', 0, NULL, 0)`
        )
        yield* Effect.promise(loadSavedSettings)
        // Applied as it starts, before anything reads its address.
        assert.strictEqual(process.env.KILN_URL, "https://kiln.example.com")
        assert.isNull(savedSettingsError())
        assert.deepStrictEqual(
          (yield* rows).map((row) => [row.scope, row.name, row.value]),
          [
            ["hearth", "KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES", "45"],
            ["hearth", "KILN_URL", "https://kiln.example.com"],
          ]
        )
        assert.strictEqual(terminalIdleTimeoutMs(), 45 * 60_000)
        // Reset from the page, it takes Kiln's default, though the variable
        // is still set, and Hearth's next start doesn't copy it in again.
        yield* write({
          name: "KILN_DATABASE_TERMINAL_IDLE_TIMEOUT_MINUTES",
          target: { scope: "hearth" },
          value: null,
        })
        yield* Effect.promise(loadSavedSettings)
        assert.deepStrictEqual(
          (yield* rows).map((row) => row.name),
          ["KILN_URL"]
        )
        assert.strictEqual(terminalIdleTimeoutMs(), 15 * 60_000)
      })
    )

    it.effect("applies Hearth's at once, and resets them", () =>
      Effect.gen(function* () {
        yield* seed
        assert.strictEqual(cliDefaultAccessDays(), 30)
        yield* write({
          name: "KILN_CLI_DEFAULT_ACCESS_DAYS",
          target: { scope: "hearth" },
          value: "7",
        })
        assert.strictEqual(cliDefaultAccessDays(), 7)
        const outOfRange = yield* write({
          name: "KILN_CLI_DEFAULT_ACCESS_DAYS",
          target: { scope: "hearth" },
          value: "900",
        })
        assert.isNotNull(outOfRange.refused)
        assert.strictEqual(cliDefaultAccessDays(), 7)
        yield* write({
          name: "KILN_CLI_DEFAULT_ACCESS_DAYS",
          target: { scope: "hearth" },
          value: null,
        })
        assert.strictEqual(cliDefaultAccessDays(), 30)
        assert.lengthOf(yield* rows, 0)
      })
    )

    it.effect("saves a Relay's only once it takes them", () =>
      Effect.gen(function* () {
        yield* seed
        yield* write({
          name: "KILN_RELAY_RESERVED_MEMORY",
          target: { scope: "relays" },
          value: "3g",
        })
        relay.refuse = "KILN_RELAY_GAME_PORT_RANGE"
        const refused = yield* write({
          name: "KILN_RELAY_GAME_PORT_RANGE",
          target: { relayId, scope: "relay" },
          value: "40000-40999",
        })
        assert.include(refused.refused, "can't start this Relay")
        assert.deepStrictEqual(
          (yield* rows).map((row) => row.scope),
          ["relays"]
        )

        relay.refuse = null
        yield* write({
          name: "KILN_RELAY_GAME_PORT_RANGE",
          target: { relayId, scope: "relay" },
          value: "40000-40999",
        })
        // It's sent what every Relay is given with its own over it.
        assert.deepStrictEqual(relay.sent.at(-1)?.settings, {
          KILN_RELAY_GAME_PORT_RANGE: "40000-40999",
          KILN_RELAY_RESERVED_MEMORY: "3g",
        })
      })
    )

    it.effect("sends Hearth's address with what each Relay is given", () =>
      Effect.gen(function* () {
        yield* seed
        yield* write({
          name: "KILN_URL",
          target: { scope: "hearth" },
          value: "https://kiln.example.com",
        })
        // As a Relay is sent its settings when it connects, even one that
        // was away for the save.
        const sent: Array<RelaySettingsWrite> = []
        yield* Effect.promise(() =>
          runAppEffect(
            "test",
            syncRelaySettings(relayId, (settings) =>
              Effect.sync(() => sent.push(settings))
            )
          )
        )
        assert.strictEqual(sent[0]?.hearthUrl, "https://kiln.example.com")
        // Nor is it kept as one of the Relay's own settings.
        assert.deepStrictEqual(
          (yield* rows).map((row) => row.scope),
          ["hearth"]
        )
      })
    )

    it.effect("still resets a secret the keyring can't decrypt", () =>
      Effect.gen(function* () {
        yield* seed
        const database = yield* Database
        yield* database.execute(
          "test.kilnSettings.unreadable",
          `INSERT INTO ${databaseTable("kiln_setting")}
             (scope, name, value, secret, updated_by, updated_at)
           VALUES ('relays', 'OTEL_EXPORTER_OTLP_HEADERS', 'v9:unreadable', 1,
                   NULL, 0)`
        )
        const view = yield* Effect.promise(() =>
          runAppEffect("test", readKilnSettings({ scope: "relays" }))
        )
        assert.isTrue(
          view.settings.find(
            (setting) => setting.name === "OTEL_EXPORTER_OTLP_HEADERS"
          )?.savedSet
        )
        const reset = yield* write({
          name: "OTEL_EXPORTER_OTLP_HEADERS",
          target: { scope: "relays" },
          value: null,
        })
        assert.isNull(reset.refused)
        assert.lengthOf(yield* rows, 0)
      })
    )
  })
})

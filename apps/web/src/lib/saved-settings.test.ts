import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, vi } from "vite-plus/test"

import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { selectRows } from "@/test/seed"

const keyring = `1:${"x".repeat(32)}`

// Hearth as it starts: a new process with its container's environment, and
// whatever was saved put over it.
const startHearth = (container: Record<string, string | undefined> = {}) =>
  Effect.promise(async () => {
    vi.resetModules()
    delete (globalThis as { kilnSavedSettings?: unknown }).kilnSavedSettings
    const environment = {
      BETTER_AUTH_SECRETS: keyring,
      KILN_ENABLE_SIGNUPS: undefined,
      KILN_RELAY_CRASH_RETRY_LIMIT: undefined,
      KILN_URL: "http://localhost:3000",
      RESEND_API_KEY: undefined,
      ...container,
    }
    for (const [name, value] of Object.entries(environment)) {
      vi.stubEnv(name, value)
    }
    const settings = await import("@/lib/saved-settings")
    await settings.applySavedSettings()
    return settings
  })

const storedRows = selectRows("setting")

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describeMysql("Hearth's saved settings", () => {
  layer(TestDatabase)((it) => {
    it.effect("apply at once when read on use, and from the next start", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        yield* Effect.promise(() =>
          hearth.saveInstallationSetting({
            name: "KILN_ENABLE_SIGNUPS",
            value: "true",
          })
        )
        expect(process.env.KILN_ENABLE_SIGNUPS).toBe("true")

        const restarted = yield* startHearth()
        expect(process.env.KILN_ENABLE_SIGNUPS).toBe("true")

        // Reset goes back to what the container gives.
        yield* Effect.promise(() =>
          restarted.saveInstallationSetting({
            name: "KILN_ENABLE_SIGNUPS",
            value: null,
          })
        )
        expect(process.env.KILN_ENABLE_SIGNUPS).toBeUndefined()
        yield* startHearth()
        expect(process.env.KILN_ENABLE_SIGNUPS).toBeUndefined()
      })
    )

    it.effect("keep a secret encrypted, and out of what the page reads", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        yield* Effect.promise(() =>
          hearth.saveInstallationSetting({
            name: "RESEND_API_KEY",
            value: "re_secret-key",
          })
        )
        // Read as Hearth starts, so the running one keeps what it has, also
        // when another setting is saved after it.
        yield* Effect.promise(() =>
          hearth.saveInstallationSetting({
            name: "KILN_ENABLE_SIGNUPS",
            value: "true",
          })
        )
        expect(process.env.RESEND_API_KEY).toBeUndefined()
        expect(JSON.stringify(yield* storedRows)).not.toContain("re_secret")
        expect(
          JSON.stringify(hearth.installationSettingValues())
        ).not.toContain("re_secret")

        const restarted = yield* startHearth()
        expect(process.env.RESEND_API_KEY).toBe("re_secret-key")
        expect(
          JSON.stringify(restarted.installationSettingValues())
        ).not.toContain("re_secret")
      })
    )

    it.effect(
      "keep what Relays read for them, out of Hearth's environment",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const hearth = yield* startHearth()
          expect(
            hearth.installationSettingsForRelays().KILN_RELAY_CRASH_RETRY_LIMIT
          ).toBe("2")
          yield* Effect.promise(() =>
            hearth.saveInstallationSetting({
              name: "KILN_RELAY_CRASH_RETRY_LIMIT",
              value: "7",
            })
          )

          const restarted = yield* startHearth()
          expect(process.env.KILN_RELAY_CRASH_RETRY_LIMIT).toBeUndefined()
          expect(
            restarted.installationSettingsForRelays()
              .KILN_RELAY_CRASH_RETRY_LIMIT
          ).toBe("7")
          expect(
            restarted.installationSettingEffective(
              "KILN_RELAY_CRASH_RETRY_LIMIT"
            )
          ).toBe("7")
        })
    )

    it.effect("refuse what Hearth couldn't start with, saving nothing", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        const refused = (name: string, value: string) =>
          Effect.promise(() =>
            hearth.saveInstallationSetting({ name, value }).then(
              () => null,
              (cause: unknown) => String(cause)
            )
          )
        expect(
          yield* refused("KILN_CLI_DEFAULT_ACCESS_DAYS", "forever")
        ).toContain("KILN_CLI_DEFAULT_ACCESS_DAYS")
        // What isn't one of Kiln's settings: the database Hearth reads them
        // from, and a variable that isn't Kiln's at all.
        expect(yield* refused("DB_HOST", "elsewhere")).toContain("DB_HOST")
        expect(yield* refused("NODE_OPTIONS", "--inspect")).toContain(
          "NODE_OPTIONS"
        )
        expect(yield* storedRows).toEqual([])
      })
    )

    it.effect("start without ones the keyring can't read", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        yield* Effect.promise(() =>
          hearth.saveInstallationSetting({
            name: "KILN_ENABLE_SIGNUPS",
            value: "true",
          })
        )
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        yield* startHearth({ BETTER_AUTH_SECRETS: `1:${"y".repeat(32)}` })
        expect(process.env.KILN_ENABLE_SIGNUPS).toBeUndefined()
      })
    )
  })
})

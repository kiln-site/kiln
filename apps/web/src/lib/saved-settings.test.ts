import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, vi } from "vite-plus/test"

import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { selectRows } from "@/test/seed"

const keyring = `1:${"x".repeat(32)}`

// Hearth as it starts: a new process with its container's environment, the
// installation's settings put in it, and then any it has no row for given
// the container's value.
const startHearth = (container: Record<string, string | undefined> = {}) =>
  Effect.promise(async () => {
    vi.resetModules()
    delete (globalThis as { kilnSavedSettings?: unknown }).kilnSavedSettings
    const environment = {
      BETTER_AUTH_SECRETS: keyring,
      KILN_CLI_DEFAULT_ACCESS_DAYS: undefined,
      KILN_ENABLE_SIGNUPS: undefined,
      KILN_RELAY_CRASH_RETRY_LIMIT: undefined,
      KILN_URL: undefined,
      RESEND_API_KEY: undefined,
      RESEND_FROM_EMAIL: undefined,
      ...container,
    }
    for (const [name, value] of Object.entries(environment)) {
      vi.stubEnv(name, value)
    }
    const settings = await import("@/lib/saved-settings")
    await settings.applySavedSettings()
    await settings.seedSettings()
    return settings
  })

const rows = selectRows("installation_setting")
const save = (
  hearth: typeof import("@/lib/saved-settings"),
  name: string,
  value: string | null
) => Effect.promise(() => hearth.saveInstallationSetting({ name, value }))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describeMysql("Kiln's settings", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "take their first value from Hearth's container, and their row's from then on",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* startHearth({ KILN_ENABLE_SIGNUPS: "true" })
          expect(yield* rows).toMatchObject([
            { name: "KILN_ENABLE_SIGNUPS", value: "true" },
          ])

          // The container says otherwise now, and a setting that had no
          // value is given one there.
          const hearth = yield* startHearth({
            KILN_CLI_DEFAULT_ACCESS_DAYS: "7",
            KILN_ENABLE_SIGNUPS: "false",
          })
          expect(process.env.KILN_ENABLE_SIGNUPS).toBe("true")
          expect(process.env.KILN_CLI_DEFAULT_ACCESS_DAYS).toBe("7")

          // Cleared, it's at its default, whatever the container says.
          yield* save(hearth, "KILN_ENABLE_SIGNUPS", "")
          expect(process.env.KILN_ENABLE_SIGNUPS).toBeUndefined()
          yield* startHearth({ KILN_ENABLE_SIGNUPS: "false" })
          expect(process.env.KILN_ENABLE_SIGNUPS).toBeUndefined()
        })
    )

    it.effect(
      "apply at once when read on use, and at the next start otherwise",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const hearth = yield* startHearth()
          yield* save(hearth, "KILN_CLI_DEFAULT_ACCESS_DAYS", "7")
          yield* save(hearth, "RESEND_FROM_EMAIL", "kiln@example.com")
          expect(process.env.KILN_CLI_DEFAULT_ACCESS_DAYS).toBe("7")
          // Read once, as Hearth starts, so it waits, and saving another
          // setting doesn't bring it in.
          yield* save(hearth, "KILN_ENABLE_SIGNUPS", "true")
          expect(process.env.RESEND_FROM_EMAIL).toBeUndefined()
          const pending = () =>
            hearth
              .installationSettings()
              .filter((setting) => setting.pending)
              .map((setting) => setting.name)
          expect(pending()).toEqual(["RESEND_FROM_EMAIL"])

          const restarted = yield* startHearth()
          expect(process.env.RESEND_FROM_EMAIL).toBe("kiln@example.com")
          expect(
            restarted.installationSettings().some((setting) => setting.pending)
          ).toBe(false)
        })
    )

    it.effect("keep a secret encrypted, and out of what the page reads", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        yield* save(hearth, "RESEND_API_KEY", "re_secret_value")
        expect(JSON.stringify(yield* rows)).not.toContain("re_secret_value")
        expect(
          hearth
            .installationSettings()
            .find((setting) => setting.name === "RESEND_API_KEY")
        ).toMatchObject({ set: true, value: null })

        yield* startHearth()
        expect(process.env.RESEND_API_KEY).toBe("re_secret_value")
      })
    )

    it.effect("outlive the key a secret was saved with", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        yield* save(hearth, "RESEND_API_KEY", "re_secret_value")
        // A new key is put first, and the old one retired a start later.
        const next = `2:${"y".repeat(32)}`
        yield* startHearth({ BETTER_AUTH_SECRETS: `${next},${keyring}` })
        yield* startHearth({ BETTER_AUTH_SECRETS: next })
        expect(process.env.RESEND_API_KEY).toBe("re_secret_value")
      })
    )

    it.effect("leave unset a secret the keyring can't open", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        yield* save(hearth, "RESEND_API_KEY", "re_secret_value")
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        yield* startHearth({ BETTER_AUTH_SECRETS: `1:${"y".repeat(32)}` })
        expect(process.env.RESEND_API_KEY).toBeUndefined()
      })
    )

    it.effect("refuse what Kiln couldn't run with, saving nothing", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        const refused = (name: string, value: string) =>
          Effect.promise(() =>
            expect(
              hearth.saveInstallationSetting({ name, value })
            ).rejects.toThrow(name)
          )
        yield* refused("KILN_CLI_DEFAULT_ACCESS_DAYS", "0")
        // Read leniently where it's used: anything but a number there means
        // no limit at all.
        yield* refused("KILN_RELAY_PASSTHROUGH_BYTES_PER_SECOND", "10MB/s")
        yield* refused("OTEL_TRACES_SAMPLER_ARG", "50%")
        yield* refused("KILN_ENABLE_SIGNUPS", "yes")
        yield* refused("KILN_RELAY_GAME_PORT_RANGE", "40000-30000")
        // The exporter couldn't decode it, and would send nothing.
        yield* refused("OTEL_EXPORTER_OTLP_HEADERS", "authorization=example%")
        yield* refused("OTEL_RESOURCE_ATTRIBUTES", `a=${"x".repeat(8_192)}`)
        // Not settings of Kiln's, though Hearth reads them.
        yield* refused("DB_HOST", "elsewhere")
        yield* refused("NODE_OPTIONS", "--require /tmp/evil.js")
        expect(yield* rows).toEqual([])
      })
    )

    it.effect(
      "take no first value a save would refuse, nor send Relays one",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          vi.spyOn(console, "warn").mockImplementation(() => undefined)
          const hearth = yield* startHearth({
            KILN_ENABLE_SIGNUPS: "true",
            KILN_RELAY_CRASH_RETRY_LIMIT: "11",
          })
          expect(yield* rows).toMatchObject([
            { name: "KILN_ENABLE_SIGNUPS", value: "true" },
          ])
          expect(hearth.installationSettingsForRelays()).toMatchObject({
            KILN_RELAY_CRASH_RETRY_LIMIT: null,
          })
        })
    )

    it.effect("wait for a MySQL that's still starting", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* startHearth({ KILN_ENABLE_SIGNUPS: "true" })
        yield* Effect.promise(async () => {
          vi.resetModules()
          delete (globalThis as { kilnSavedSettings?: unknown })
            .kilnSavedSettings
          vi.stubEnv("KILN_ENABLE_SIGNUPS", undefined)
          const { databasePool } = await import("@/lib/database")
          const query = databasePool.query.bind(databasePool)
          let refusals = 2
          vi.spyOn(databasePool, "query").mockImplementation(((
            ...asked: Parameters<typeof query>
          ) =>
            refusals-- > 0
              ? Promise.reject(
                  Object.assign(new Error("connect ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  })
                )
              : query(...asked)) as typeof databasePool.query)
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
          const settings = await import("@/lib/saved-settings")
          const started = settings.applySavedSettings()
          await vi.advanceTimersByTimeAsync(4_000)
          await started
        })
        expect(process.env.KILN_ENABLE_SIGNUPS).toBe("true")
      })
    )

    it.effect("keep Kiln's address as one origin, and never without one", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const address = "https://kiln.example.test"
        const hearth = yield* startHearth({ KILN_URL: `${address}/` })
        expect(yield* rows).toMatchObject([
          { name: "KILN_URL", value: address },
        ])
        expect(hearth.installationSettingsForRelays().KILN_URL).toBe(address)

        const refused = (value: string) =>
          Effect.promise(() =>
            expect(
              hearth.saveInstallationSetting({ name: "KILN_URL", value })
            ).rejects.toThrow("KILN_URL")
          )
        yield* refused("")
        yield* refused("kiln.example.test")
        yield* refused("https://kiln.example.test/panel")
        yield* refused("https://someone:secret@kiln.example.test")
        yield* refused("ftp://kiln.example.test")
        expect(yield* rows).toMatchObject([
          { name: "KILN_URL", value: address },
        ])

        // Hearth reads it as it starts, so a new one waits for that.
        yield* save(hearth, "KILN_URL", "https://moved.example.test:443/")
        expect(process.env.KILN_URL).toBe(`${address}/`)
        expect(
          hearth.installationSettings().find(({ name }) => name === "KILN_URL")
        ).toMatchObject({ pending: true, value: "https://moved.example.test" })
        yield* startHearth({ KILN_URL: `${address}/` })
        expect(process.env.KILN_URL).toBe("https://moved.example.test")
      })
    )

    it.effect("change one row, whatever else changed under Hearth", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        // As an import does: rows change under a Hearth that read them.
        const other = yield* startHearth()
        yield* save(other, "KILN_ENABLE_SIGNUPS", "true")
        yield* save(hearth, "KILN_CLI_DEFAULT_ACCESS_DAYS", "7")

        yield* startHearth()
        expect(process.env.KILN_ENABLE_SIGNUPS).toBe("true")
        expect(process.env.KILN_CLI_DEFAULT_ACCESS_DAYS).toBe("7")
        // And Hearth runs with what replaced them once it reads them again.
        yield* save(other, "KILN_ENABLE_SIGNUPS", "")
        yield* Effect.promise(() => hearth.refreshSavedSettings())
        expect(process.env.KILN_ENABLE_SIGNUPS).toBeUndefined()
      })
    )

    it.effect("give Relays the ones Relays read, and no others", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const hearth = yield* startHearth()
        yield* save(hearth, "KILN_RELAY_CRASH_RETRY_LIMIT", "4")
        yield* save(hearth, "RESEND_API_KEY", "re_secret_value")
        const sent = hearth.installationSettingsForRelays()
        expect(sent).toMatchObject({
          KILN_RELAY_CRASH_RETRY_LIMIT: "4",
          KILN_RELAY_CRASH_STABILITY_SECONDS: null,
        })
        expect(Object.keys(sent)).not.toContain("RESEND_API_KEY")
        expect(Object.keys(sent)).not.toContain("KILN_ENABLE_SIGNUPS")
        // A Relay-read setting isn't Hearth's to run with.
        expect(process.env.KILN_RELAY_CRASH_RETRY_LIMIT).toBeUndefined()
      })
    )
  })
})

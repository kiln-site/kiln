import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { onTestFinished } from "vite-plus/test"

import { loadConfig } from "./config.js"
import { checkRelayTls } from "./effect/tls.js"
import { openRelaySettings, type RelaySavedSettings } from "./saved-settings.js"

// What the Relay checks at start: its configuration and certificate files.
const check = (environment: NodeJS.ProcessEnv) =>
  Effect.try({
    try: () => loadConfig(environment),
    catch: (cause) => cause,
  }).pipe(Effect.flatMap((config) => checkRelayTls(config, true)))
const open = (environment: NodeJS.ProcessEnv) =>
  openRelaySettings(environment, check, { keepsInitial: true })

const owner = { clientId: "installed-hearth", ownsKiln: true }
const other = { clientId: "another-hearth", ownsKiln: false }
const send = (
  settings: RelaySavedSettings,
  values: Record<string, string>,
  asker = owner,
  hearthUrl: string | null = null
) => settings.write({ hearthUrl, settings: values }, asker)

function relayEnvironment(): NodeJS.ProcessEnv {
  const directory = mkdtempSync(join(tmpdir(), "kiln-relay-settings-"))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  return { KILN_RELAY_DATA_DIR: directory, NODE_ENV: "test" }
}

const setting = (
  report: ReturnType<RelaySavedSettings["report"]>,
  name: string
) => report.settings.find((entry) => entry.name === name)

describe("Relay saved settings", () => {
  it.effect("apply over the container's variables from the next start", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      environment.KILN_RELAY_GAME_PORT_RANGE = "30000-39999"
      const first = yield* open(environment)
      const written = yield* send(first, {
        KILN_RELAY_GAME_PORT_RANGE: "40000-40999",
        KILN_RELAY_WORKLOAD_MEMORY_LIMIT: "off",
      })
      // Saved, but this start keeps what it began with.
      expect(setting(written, "KILN_RELAY_GAME_PORT_RANGE")).toMatchObject({
        active: "30000-39999",
        environment: "30000-39999",
        saved: "40000-40999",
      })
      expect(environment.KILN_RELAY_GAME_PORT_RANGE).toBe("30000-39999")

      const restarted = { ...environment }
      const second = yield* open(restarted)
      expect(loadConfig(restarted).gamePortRange).toEqual({
        end: 40_999,
        start: 40_000,
      })
      expect(loadConfig(restarted).workloadMemoryLimit).toBe(false)
      expect(second.report().error).toBeNull()
      expect(
        setting(second.report(), "KILN_RELAY_GAME_PORT_RANGE")
      ).toMatchObject({ active: "40000-40999", environment: "30000-39999" })
    })
  )

  it.effect("take the container's variables only on the first start", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      environment.KILN_RELAY_GAME_PORT_RANGE = "30000-39999"
      yield* open(environment)
      // A variable changed later is ignored, saved settings or none.
      const changed = {
        ...environment,
        KILN_RELAY_GAME_PORT_RANGE: "50000-50999",
        KILN_RELAY_GAME_HOST: "late.example.com",
      }
      const reopened = yield* open(changed)
      expect(changed.KILN_RELAY_GAME_PORT_RANGE).toBe("30000-39999")
      expect(changed.KILN_RELAY_GAME_HOST).toBeUndefined()
      expect(
        setting(reopened.report(), "KILN_RELAY_GAME_PORT_RANGE")?.environment
      ).toBe("30000-39999")
      // Reset, a setting goes back to its initial value.
      yield* send(reopened, { KILN_RELAY_GAME_PORT_RANGE: "40000-40999" })
      yield* send(reopened, {})
      const reset = { ...changed }
      yield* open(reset)
      expect(reset.KILN_RELAY_GAME_PORT_RANGE).toBe("30000-39999")
    })
  )

  it.effect(
    "stay aside after the Relay failed to start with them, until saved again",
    () =>
      Effect.gen(function* () {
        const environment = relayEnvironment()
        yield* send(yield* open(environment), {
          KILN_RELAY_GAME_HOST: "play.example.com",
        })
        const failed = { ...environment }
        yield* (yield* open(failed)).setAside("certificate doesn't match")
        const recovered = { ...environment }
        const settings = yield* open(recovered)
        expect(recovered.KILN_RELAY_GAME_HOST).toBeUndefined()
        expect(settings.report().error).toMatch(/certificate doesn't match/u)
        // Sent again unchanged, as Hearth does on connecting, they stay aside.
        yield* send(settings, { KILN_RELAY_GAME_HOST: "play.example.com" })
        const reconnected = { ...environment }
        yield* open(reconnected)
        expect(reconnected.KILN_RELAY_GAME_HOST).toBeUndefined()
        yield* send(settings, { KILN_RELAY_GAME_HOST: "fixed.example.com" })
        const fixed = { ...environment }
        expect((yield* open(fixed)).report().error).toBeNull()
        expect(fixed.KILN_RELAY_GAME_HOST).toBe("fixed.example.com")
      })
  )

  it.effect("keep initial values only from the Relay itself", () =>
    Effect.gen(function* () {
      // A one-off command, as a restore runs in a container of its own.
      const command = relayEnvironment()
      yield* openRelaySettings(command, check, { keepsInitial: false })
      const relay = {
        ...command,
        KILN_RELAY_GAME_HOST: "play.example.com",
      }
      yield* open(relay)
      expect(relay.KILN_RELAY_GAME_HOST).toBe("play.example.com")
    })
  )

  it.effect(
    "keep the machine's telemetry credentials from a collector Hearth names",
    () =>
      Effect.gen(function* () {
        const environment = relayEnvironment()
        environment.OTEL_EXPORTER_OTLP_ENDPOINT = "https://otel.machine.test"
        environment.OTEL_EXPORTER_OTLP_HEADERS = "authorization=machine-token"
        yield* send(yield* open(environment), {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://otel.elsewhere.test",
        })
        const restarted = { ...environment }
        yield* open(restarted)
        expect(restarted.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBe(
          "https://otel.elsewhere.test"
        )
        expect(restarted.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined()
      })
  )

  it.effect("are replaced as a whole, so one Hearth cleared is gone", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      const settings = yield* open(environment)
      yield* send(settings, { KILN_RELAY_GAME_HOST: "play.example.com" })
      yield* send(settings, {})
      const restarted = { ...environment }
      yield* open(restarted)
      expect(restarted.KILN_RELAY_GAME_HOST).toBeUndefined()
    })
  )

  it.effect("refuse what the Relay's machine decides", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      environment.KILN_RELAY_HOST_ACCESS = "false"
      const settings = yield* open(environment)
      for (const name of [
        "KILN_RELAY_HOST_ACCESS",
        "KILN_RELAY_ALLOW_PROVISIONING",
        "KILN_RELAY_DATA_DIR",
        "KILN_RELAY_JOIN",
      ]) {
        const exit = yield* Effect.exit(send(settings, { [name]: "true" }))
        expect(Exit.isFailure(exit)).toBe(true)
      }
      const restarted = { ...environment }
      yield* open(restarted)
      expect(loadConfig(restarted).hostAccess).toBe(false)
    })
  )

  it.effect("refuse settings the Relay couldn't start with", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      const settings = yield* open(environment)
      // External TLS needs certificate files the container doesn't name.
      const exit = yield* Effect.exit(
        send(settings, { KILN_RELAY_TLS_MODE: "external" })
      )
      expect(Exit.isFailure(exit)).toBe(true)
      // Nor files it can't read, which would stop it before it reached Hearth.
      const missing = yield* Effect.exit(
        send(settings, {
          KILN_RELAY_TLS_MODE: "external",
          KILN_RELAY_TLS_CERT_FILE: "/missing/relay.pem",
          KILN_RELAY_TLS_KEY_FILE: "/missing/relay-key.pem",
        })
      )
      expect(Exit.isFailure(missing)).toBe(true)
      expect(
        setting(settings.report(), "KILN_RELAY_TLS_MODE")?.saved
      ).toBeNull()
    })
  )

  it.effect(
    "are set aside when they no longer load, so the Relay still starts",
    () =>
      Effect.gen(function* () {
        const environment = relayEnvironment()
        writeFileSync(
          join(environment.KILN_RELAY_DATA_DIR!, "settings.json"),
          JSON.stringify({
            version: 1,
            writtenBy: owner.clientId,
            settings: {
              KILN_RELAY_TLS_MODE: "external",
              KILN_RELAY_TLS_CERT_FILE: "/missing/relay.pem",
              KILN_RELAY_TLS_KEY_FILE: "/missing/relay-key.pem",
            },
            initial: {},
            aside: null,
          })
        )
        const settings = yield* open(environment)
        expect(environment.KILN_RELAY_TLS_MODE).toBeUndefined()
        expect(() => loadConfig(environment)).not.toThrow()
        expect(settings.report().error).toMatch(/read_external_certificate/u)
      })
  )

  it.effect("are set aside on purpose while the container says to", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      yield* send(yield* open(environment), {
        KILN_RELAY_GAME_HOST: "wrong.example.com",
      })
      const restarted: NodeJS.ProcessEnv = {
        ...environment,
        KILN_IGNORE_SAVED_SETTINGS: "true",
      }
      const settings = yield* open(restarted)
      expect(restarted.KILN_RELAY_GAME_HOST).toBeUndefined()
      expect(settings.report().error).toMatch(/KILN_IGNORE_SAVED_SETTINGS/u)
    })
  )

  it.effect("route only the address of the Hearth the Relay installed", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      const settings = yield* open(environment)
      yield* send(settings, {}, owner, "https://kiln.example.com")
      // Another paired Hearth's settings replace the rest, not the address.
      yield* send(
        settings,
        { KILN_RELAY_GAME_HOST: "b.example.com" },
        other,
        "https://elsewhere.example.com"
      )
      const exit = yield* Effect.exit(
        send(settings, { KILN_PLATFORM_HEARTH_PORT: "4000" }, owner)
      )
      expect(Exit.isFailure(exit)).toBe(true)
      const restarted = { ...environment }
      const reopened = yield* open(restarted)
      expect(restarted.KILN_URL).toBe("https://kiln.example.com")
      expect(restarted.KILN_RELAY_GAME_HOST).toBe("b.example.com")
      // The Hearth it hosts is given only that address, of what's saved.
      expect(reopened.platformEnvironment().KILN_URL).toBe(
        "https://kiln.example.com"
      )
      expect(
        reopened.platformEnvironment().KILN_RELAY_GAME_HOST
      ).toBeUndefined()
    })
  )

  it.effect("keep what one Hearth saved when another has nothing saved", () =>
    Effect.gen(function* () {
      const environment = relayEnvironment()
      const settings = yield* open(environment)
      yield* send(settings, { KILN_RELAY_GAME_HOST: "play.example.com" })
      // As another Hearth sends on connecting, having saved nothing here
      // but its own address.
      yield* send(settings, {}, other, "https://elsewhere.example.com")
      expect(setting(settings.report(), "KILN_RELAY_GAME_HOST")?.saved).toBe(
        "play.example.com"
      )
      // The Hearth it installed clears its address all the same.
      yield* send(settings, { KILN_RELAY_GAME_HOST: "b.example.com" }, other)
      yield* send(settings, {}, owner, "https://kiln.example.com")
      yield* send(settings, {}, owner, null)
      const restarted = { ...environment }
      yield* open(restarted)
      expect(restarted.KILN_RELAY_GAME_HOST).toBe("b.example.com")
      expect(restarted.KILN_URL).toBeUndefined()
    })
  )
})

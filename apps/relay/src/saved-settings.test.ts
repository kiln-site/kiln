import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test"

import { applySavedSettings } from "./saved-settings.js"

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kiln-relay-settings-"))
})
afterEach(() => {
  rmSync(dataDir, { force: true, recursive: true })
})

// A Relay's environment as its container gives it.
const container = (
  more: Record<string, string> = {}
): Record<string, string | undefined> => ({
  KILN_RELAY_DATA_DIR: dataDir,
  NODE_ENV: "production",
  ...more,
})
const file = () => join(dataDir, "settings.json")
const stored = () => JSON.parse(readFileSync(file(), "utf8")) as unknown

describe("a Relay's saved settings", () => {
  it("are the Relay's environment from its next start, until reset", async () => {
    const first = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "2" })
    await Effect.runPromise(
      applySavedSettings(first).write({
        name: "KILN_RELAY_CRASH_RETRY_LIMIT",
        value: "7",
      })
    )
    // The running Relay keeps what it started with.
    expect(first.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("2")
    expect(stored()).toEqual({ KILN_RELAY_CRASH_RETRY_LIMIT: "7" })

    const second = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "2" })
    const settings = applySavedSettings(second)
    expect(second.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("7")

    await Effect.runPromise(
      settings.write({ name: "KILN_RELAY_CRASH_RETRY_LIMIT", value: null })
    )
    const third = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "2" })
    applySavedSettings(third)
    expect(third.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("2")
  })

  it("refuse a value the Relay couldn't start with, saving nothing", async () => {
    const settings = applySavedSettings(container())
    await expect(
      Effect.runPromise(
        settings.write({
          name: "KILN_RELAY_GAME_PORT_RANGE",
          value: "not-a-range",
        })
      )
    ).rejects.toThrow("KILN_RELAY_GAME_PORT_RANGE")
    expect(() => stored()).toThrow()
  })

  it("takes only Kiln's settings, from the page or the file", async () => {
    const settings = applySavedSettings(container())
    // What limits Hearth on this machine, where the Relay keeps its data,
    // what isn't Kiln's, and Hearth's address on a Relay that doesn't run it.
    for (const name of [
      "KILN_RELAY_HOST_ACCESS",
      "KILN_RELAY_DATA_DIR",
      "NODE_OPTIONS",
      "KILN_URL",
    ]) {
      await expect(
        Effect.runPromise(settings.write({ name, value: "true" }))
      ).rejects.toThrow(name)
    }

    writeFileSync(
      file(),
      JSON.stringify({
        KILN_RELAY_CRASH_RETRY_LIMIT: "7",
        KILN_RELAY_HOST_ACCESS: "true",
        NODE_OPTIONS: "--require=/data/evil.js",
      })
    )
    const environment = container()
    applySavedSettings(environment)
    expect(environment.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("7")
    expect(environment.KILN_RELAY_HOST_ACCESS).toBeUndefined()
    expect(environment.NODE_OPTIONS).toBeUndefined()
  })

  it("says where it differs from the installation, until it's given its value", async () => {
    const settings = applySavedSettings(
      container({ KILN_RELAY_CRASH_RETRY_LIMIT: "5" })
    )
    const installation = {
      KILN_RELAY_CRASH_RETRY_LIMIT: "2",
      // Unset here, which comes to the same as the default there.
      KILN_RELAY_CRASH_STABILITY_SECONDS: "300",
    }
    const read = (name: string) =>
      settings.read(installation).find((setting) => setting.name === name)

    expect(read("KILN_RELAY_CRASH_RETRY_LIMIT")).toMatchObject({
      differs: true,
      value: "5",
    })
    expect(read("KILN_RELAY_CRASH_STABILITY_SECONDS")?.differs).toBe(false)
    // One the installation said nothing of.
    expect(read("KILN_BACKUP_TIMEOUT")?.differs).toBe(false)

    await Effect.runPromise(
      settings.write({ name: "KILN_RELAY_CRASH_RETRY_LIMIT", value: "2" })
    )
    expect(read("KILN_RELAY_CRASH_RETRY_LIMIT")).toMatchObject({
      differs: false,
      // Still running with what it started with.
      pending: true,
      value: "2",
    })
  })

  it("leaves a setting unset over its container's value when saved blank", async () => {
    await Effect.runPromise(
      applySavedSettings(
        container({ KILN_RELAY_CRASH_RETRY_LIMIT: "5" })
      ).write({ name: "KILN_RELAY_CRASH_RETRY_LIMIT", value: "" })
    )
    const environment = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "5" })
    const settings = applySavedSettings(environment)
    expect(environment.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("")
    expect(
      settings
        .read({ KILN_RELAY_CRASH_RETRY_LIMIT: "2" })
        .find(({ name }) => name === "KILN_RELAY_CRASH_RETRY_LIMIT")?.differs
    ).toBe(false)
  })

  it("compares a secret without answering with it", async () => {
    const settings = applySavedSettings(container())
    await Effect.runPromise(
      settings.write({
        name: "OTEL_EXPORTER_OTLP_HEADERS",
        value: "authorization=secret-token",
      })
    )
    const sha256 = (value: string) =>
      createHash("sha256").update(value).digest("hex")
    const headers = (installation: string) =>
      settings
        .read({ OTEL_EXPORTER_OTLP_HEADERS: sha256(installation) })
        .find(({ name }) => name === "OTEL_EXPORTER_OTLP_HEADERS")

    expect(headers("authorization=secret-token")?.differs).toBe(false)
    expect(headers("authorization=another")?.differs).toBe(true)
    expect(JSON.stringify(settings.read({}))).not.toContain("secret-token")
  })

  it("starts without a file it can't read", () => {
    writeFileSync(file(), "{ not json")
    const environment = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "2" })
    expect(() => applySavedSettings(environment)).not.toThrow()
    expect(environment.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("2")
  })
})

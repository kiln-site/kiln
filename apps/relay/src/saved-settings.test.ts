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

// A Relay as it starts, and what it answers Hearth sending it settings.
const relay = (environment = container()) => {
  const settings = applySavedSettings(environment)
  return (
    sent: Record<string, string | null>,
    force: ReadonlyArray<string> = []
  ) => Effect.runPromise(settings.take({ force: [...force], settings: sent }))
}

describe("the installation's settings on a Relay", () => {
  it("are its environment from its next start, in place of its container's", async () => {
    const take = relay()
    expect(
      await take({
        KILN_RELAY_CRASH_RETRY_LIMIT: "7",
        KILN_RELAY_CRASH_STABILITY_SECONDS: null,
      })
    ).toEqual({ conflicts: [], pending: ["KILN_RELAY_CRASH_RETRY_LIMIT"] })
    expect(stored()).toEqual({
      KILN_RELAY_CRASH_RETRY_LIMIT: "7",
      KILN_RELAY_CRASH_STABILITY_SECONDS: null,
    })

    // Started again, with no word from Hearth yet.
    const restarted = container()
    const again = relay(restarted)
    expect(restarted.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("7")
    // It runs with it now, and takes a later change.
    expect(await again({ KILN_RELAY_CRASH_RETRY_LIMIT: "7" })).toEqual({
      conflicts: [],
      pending: [],
    })
    await again({ KILN_RELAY_CRASH_RETRY_LIMIT: null })
    const third = container()
    relay(third)
    expect(third.KILN_RELAY_CRASH_RETRY_LIMIT).toBeUndefined()
  })

  it("keep what its own container sets otherwise, until Hearth says to take theirs", async () => {
    const take = relay(
      container({
        KILN_RELAY_CRASH_RETRY_LIMIT: "5",
        // The default, written out: the same as the installation leaving it
        // unset.
        KILN_RELAY_CRASH_STABILITY_SECONDS: "300",
      })
    )
    const installation = {
      KILN_RELAY_CRASH_RETRY_LIMIT: "2",
      KILN_RELAY_CRASH_STABILITY_SECONDS: null,
    }
    expect(await take(installation)).toEqual({
      conflicts: [{ name: "KILN_RELAY_CRASH_RETRY_LIMIT", value: "5" }],
      pending: [],
    })
    // Still its own the next time it joins.
    const environment = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "5" })
    const rejoined = relay(environment)
    expect(environment.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("5")
    expect((await rejoined(installation)).conflicts).toHaveLength(1)

    expect(
      await rejoined(installation, ["KILN_RELAY_CRASH_RETRY_LIMIT"])
    ).toEqual({ conflicts: [], pending: ["KILN_RELAY_CRASH_RETRY_LIMIT"] })
    const taken = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "5" })
    const after = relay(taken)
    expect(taken.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("2")
    // Having taken it once, it follows the installation from then on.
    expect(
      await after({ ...installation, KILN_RELAY_CRASH_RETRY_LIMIT: "3" })
    ).toEqual({ conflicts: [], pending: ["KILN_RELAY_CRASH_RETRY_LIMIT"] })
  })

  it("refuse what the Relay couldn't start with, keeping nothing", async () => {
    const take = relay()
    await expect(
      take({ KILN_RELAY_GAME_PORT_RANGE: "not-a-range" })
    ).rejects.toThrow("KILN_RELAY_GAME_PORT_RANGE")
    // Read after the Relay's other settings, by a reader that takes only
    // true or false.
    await expect(
      take({ KILN_RELAY_DISCOVER_PUBLIC_IP: "yes" })
    ).rejects.toThrow("KILN_RELAY_DISCOVER_PUBLIC_IP")
    // Allowed alone, but not beside the others: fewer than one game server
    // may have.
    await expect(
      take({ KILN_RELAY_BROWSER_SESSIONS_MAX: "10" })
    ).rejects.toThrow("KILN_RELAY_BROWSER_SESSIONS_PER_INSTANCE_MAX")
    expect(() => stored()).toThrow()
  })

  it("are only the settings Relays read, from Hearth or the file", async () => {
    // What limits Hearth on this machine, where the Relay keeps its data,
    // what its process runs, and a setting only Hearth reads.
    await relay()({
      KILN_ENABLE_SIGNUPS: "true",
      KILN_RELAY_DATA_DIR: "/elsewhere",
      KILN_RELAY_HOST_ACCESS: "true",
      NODE_OPTIONS: "--require /tmp/evil.js",
    })
    expect(() => stored()).toThrow()

    writeFileSync(
      file(),
      JSON.stringify({
        KILN_RELAY_CRASH_RETRY_LIMIT: "4",
        KILN_RELAY_HOST_ACCESS: "true",
        NODE_OPTIONS: "--require /tmp/evil.js",
      })
    )
    const environment = container()
    relay(environment)
    expect(environment).toMatchObject({ KILN_RELAY_CRASH_RETRY_LIMIT: "4" })
    expect(environment.KILN_RELAY_HOST_ACCESS).toBeUndefined()
    expect(environment.NODE_OPTIONS).toBeUndefined()
  })

  it("hold Kiln's address, which no Relay waits on a restart for", async () => {
    const take = relay()
    expect(await take({ KILN_URL: "https://kiln.example.test/" })).toEqual({
      conflicts: [],
      pending: [],
    })
    expect(stored()).toEqual({ KILN_URL: "https://kiln.example.test" })
    await expect(take({ KILN_URL: "kiln.example.test/panel" })).rejects.toThrow(
      "KILN_URL"
    )
    expect(stored()).toEqual({ KILN_URL: "https://kiln.example.test" })
    // An installation that has none, as a Hearth started without one.
    expect(await take({ KILN_URL: null })).toEqual({
      conflicts: [],
      pending: [],
    })
  })

  it("never answer with a secret", async () => {
    const take = relay(
      container({ OTEL_EXPORTER_OTLP_HEADERS: "authorization=its-own-token" })
    )
    const answer = await take({
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=the-installations",
    })
    expect(answer.conflicts).toEqual([
      { name: "OTEL_EXPORTER_OTLP_HEADERS", value: null },
    ])
    expect(JSON.stringify(answer)).not.toContain("token")
  })

  it("start without a file that can't be read", () => {
    writeFileSync(file(), "{ not json")
    const environment = container({ KILN_RELAY_CRASH_RETRY_LIMIT: "2" })
    expect(() => applySavedSettings(environment)).not.toThrow()
    expect(environment.KILN_RELAY_CRASH_RETRY_LIMIT).toBe("2")
  })
})

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"

import { loadInstallationSettings } from "./installation-settings.js"

describe("the installation's settings a Relay keeps", () => {
  it.effect(
    "rejects public, misaligned and tunnel ranges without losing the saved network pool",
    () =>
      withDataFolder((folder) =>
        Effect.gen(function* () {
          const container = { KILN_RELAY_DATA_DIR: folder }
          const relay = loadInstallationSettings(container)
          const save = (value: string) =>
            relay.take({
              settings: { KILN_RELAY_NETWORK_POOL: value },
              take: [],
            })
          const answer = yield* save("10.80.0.0/12")
          assert.deepStrictEqual(answer.restart, [])
          for (const invalid of [
            "8.8.0.0/16",
            "10.80.1.0/12",
            "10.128.0.0/10",
            "10.0.0.0/8",
            "172.31.0.0/25",
            "192.168.1.1/24",
          ]) {
            yield* Effect.flip(save(invalid))
          }
          assert.strictEqual(
            loadInstallationSettings(container).kept("KILN_RELAY_NETWORK_POOL"),
            "10.80.0.0/12"
          )
        })
      )
  )

  it.effect("are read at its next start, from the file it kept them in", () =>
    withDataFolder((folder) =>
      Effect.gen(function* () {
        const container = { KILN_RELAY_DATA_DIR: folder }
        const joined = loadInstallationSettings(container)
        const answer = yield* joined.take({
          settings: {
            KILN_BACKUP_TIMEOUT: "90",
            KILN_RELAY_CRASH_RETRY_LIMIT: null,
            // Hearth's own, which a Relay doesn't keep.
            KILN_ENABLE_SIGNUPS: "true",
          },
          take: [],
        })
        // The running Relay read its settings before these came.
        assert.strictEqual(joined.environment.KILN_BACKUP_TIMEOUT, undefined)
        assert.deepStrictEqual(answer, {
          differs: [],
          restart: ["KILN_BACKUP_TIMEOUT"],
        })

        // The format a later release still has to read.
        assert.deepStrictEqual(
          JSON.parse(readFileSync(join(folder, "settings.json"), "utf8")),
          {
            settings: {
              KILN_RELAY_CRASH_RETRY_LIMIT: null,
              KILN_BACKUP_TIMEOUT: "90",
            },
            taken: [],
          }
        )

        const restarted = loadInstallationSettings(container)
        assert.strictEqual(restarted.environment.KILN_BACKUP_TIMEOUT, "90")
        assert.deepStrictEqual(
          yield* restarted.take({ settings: {}, take: [] }),
          { differs: [], restart: [] }
        )
      })
    )
  )

  it.effect(
    "leave what the Relay's own container sets until it's told to take them",
    () =>
      withDataFolder((folder) =>
        Effect.gen(function* () {
          const container = {
            KILN_RELAY_DATA_DIR: folder,
            KILN_BACKUP_TIMEOUT: "30",
            KILN_RELAY_DISCOVER_PUBLIC_IP: "true",
            OTEL_EXPORTER_OTLP_HEADERS: "authorization=own",
          }
          const sent = {
            KILN_BACKUP_TIMEOUT: "90",
            // Unset is the same as the default the container spells out.
            KILN_RELAY_DISCOVER_PUBLIC_IP: null,
            OTEL_EXPORTER_OTLP_HEADERS: "authorization=installation",
          }
          const relay = loadInstallationSettings(container)
          assert.deepStrictEqual(
            yield* relay.take({ settings: sent, take: [] }),
            {
              differs: [
                { name: "KILN_BACKUP_TIMEOUT", value: "30" },
                // A secret is only said to differ.
                { name: "OTEL_EXPORTER_OTLP_HEADERS", value: null },
              ],
              restart: [],
            }
          )
          assert.strictEqual(
            loadInstallationSettings(container).environment.KILN_BACKUP_TIMEOUT,
            "30"
          )

          assert.deepStrictEqual(
            yield* relay.take({
              settings: sent,
              take: ["KILN_BACKUP_TIMEOUT"],
            }),
            {
              differs: [{ name: "OTEL_EXPORTER_OTLP_HEADERS", value: null }],
              restart: ["KILN_BACKUP_TIMEOUT"],
            }
          )
          // Taken once, it follows the installation from then on, unset too.
          const restarted = loadInstallationSettings(container)
          assert.strictEqual(restarted.environment.KILN_BACKUP_TIMEOUT, "90")
          yield* restarted.take({
            settings: { KILN_BACKUP_TIMEOUT: null },
            take: [],
          })
          assert.strictEqual(
            loadInstallationSettings(container).environment.KILN_BACKUP_TIMEOUT,
            undefined
          )
        })
      )
  )

  it.effect("keep nothing the Relay couldn't start with", () =>
    withDataFolder((folder) =>
      Effect.gen(function* () {
        const container = { KILN_RELAY_DATA_DIR: folder }
        const relay = loadInstallationSettings(container)
        const refused = yield* Effect.flip(
          relay.take({
            // Allowed alone, but more than the Relay's sessions in all.
            settings: { KILN_RELAY_BROWSER_SESSIONS_PER_USER_MAX: "1000" },
            take: [],
          })
        )
        assert.match(
          String(refused),
          /KILN_RELAY_BROWSER_SESSIONS_PER_USER_MAX/u
        )
        const unknown = yield* Effect.flip(
          relay.take({
            settings: { KILN_BACKUP_TIMEOUT: "soon" },
            take: [],
          })
        )
        assert.match(String(unknown), /KILN_BACKUP_TIMEOUT/u)

        assert.deepStrictEqual(
          loadInstallationSettings(container).environment
            .KILN_RELAY_BROWSER_SESSIONS_PER_USER_MAX,
          undefined
        )
      })
    )
  )

  it.effect(
    "have Kiln's address in place of the one the Relay was started with",
    () =>
      withDataFolder((folder) =>
        Effect.gen(function* () {
          // The Relay that runs Kiln is started with the address to install
          // it at, which is the installation's from then on.
          const container = {
            KILN_RELAY_DATA_DIR: folder,
            KILN_URL: "https://kiln.example.test",
          }
          const relay = loadInstallationSettings(container)
          assert.strictEqual(relay.kept("KILN_URL"), null)
          const answer = yield* relay.take({
            settings: { KILN_URL: "https://moved.example.test/" },
            take: [],
          })
          // Neither its own to keep, nor one it waits on a restart for.
          assert.deepStrictEqual(answer, { differs: [], restart: [] })
          assert.strictEqual(
            relay.kept("KILN_URL"),
            "https://moved.example.test"
          )
          assert.strictEqual(
            loadInstallationSettings(container).environment.KILN_URL,
            "https://moved.example.test"
          )

          const refused = yield* Effect.flip(
            relay.take({
              settings: { KILN_URL: "https://user:pass@moved.example.test" },
              take: [],
            })
          )
          assert.match(String(refused), /KILN_URL/u)
        })
      )
  )

  it("start the Relay without a file it can't read", () => {
    const folder = mkdtempSync(join(tmpdir(), "kiln-relay-settings-"))
    try {
      writeFileSync(join(folder, "settings.json"), "{ not json")
      const relay = loadInstallationSettings({
        KILN_RELAY_DATA_DIR: folder,
        KILN_BACKUP_TIMEOUT: "30",
      })
      assert.strictEqual(relay.environment.KILN_BACKUP_TIMEOUT, "30")
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})

const withDataFolder = <A, E>(
  use: (folder: string) => Effect.Effect<A, E>
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "kiln-relay-settings-"))),
    use,
    (folder) =>
      Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
  )

import { assert, layer } from "@effect/vitest"
import { Effect, Logger, References } from "effect"
import { SqlClient } from "effect/sql"
import { afterEach, vi } from "vite-plus/test"

import {
  ensureInstallationId,
  reportInstallationCreated,
} from "@/effect/installation"
import { databaseTableName } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"

afterEach(() => {
  vi.unstubAllEnvs()
})

// The `installation.created` events Hearth's reports log, with their
// attributes, as its telemetry would export them.
const reportedCreations = (starts: number) =>
  Effect.gen(function* () {
    const events: Array<Record<string, unknown>> = []
    const collector = Logger.make((options) => {
      const attributes = options.fiber.getRef(References.CurrentLogAnnotations)
      if (attributes["kiln.event"] === "installation.created") {
        events.push({ ...attributes })
      }
    })
    yield* Effect.all(
      Array.from({ length: starts }, () => reportInstallationCreated()),
      { concurrency: "unbounded" }
    ).pipe(Effect.provide(Logger.layer([collector])))
    return events
  })

describeMysql("Installation ID", () => {
  layer(TestDatabase)((it) => {
    it.effect("generates one ID that every later start keeps", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALLATION_ID", "")

        const generated = yield* ensureInstallationId()
        const restarted = yield* ensureInstallationId()

        assert.match(generated, /^[0-9a-f-]{36}$/u)
        assert.strictEqual(restarted, generated)
      })
    )

    it.effect("keeps KILN_INSTALLATION_ID after the variable is removed", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALLATION_ID", "")
        yield* ensureInstallationId()

        vi.stubEnv("KILN_INSTALLATION_ID", "kiln-production")
        const configured = yield* ensureInstallationId()
        vi.stubEnv("KILN_INSTALLATION_ID", "")
        const removed = yield* ensureInstallationId()

        assert.strictEqual(configured, "kiln-production")
        assert.strictEqual(removed, "kiln-production")
      })
    )

    // Regression: Hearths restarting at once with KILN_INSTALLATION_ID
    // deadlocked saving it over the saved one, and one failed to start.
    it.effect("restarts several Hearths at once with a configured ID", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALLATION_ID", "kiln-production")
        yield* ensureInstallationId()

        // A race, so it's run several times over.
        for (let round = 0; round < 20; round++) {
          const restarted = yield* Effect.all(
            Array.from({ length: 4 }, () => ensureInstallationId()),
            { concurrency: "unbounded" }
          )
          assert.deepStrictEqual(restarted, Array(4).fill("kiln-production"))
        }
      })
    )
  })
})

describeMysql("A new installation's report", () => {
  layer(TestDatabase)((it) => {
    it.effect("is made once, though several Hearths start it at once", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALLATION_ID", "")
        vi.stubEnv("KILN_INSTALL_METHOD", "script")
        vi.stubEnv("KILN_INSTALL_DOCKER_INSTALLED", "true")

        yield* Effect.all([ensureInstallationId(), ensureInstallationId()], {
          concurrency: "unbounded",
        })
        const first = yield* reportedCreations(2)
        yield* ensureInstallationId()
        const restarted = yield* reportedCreations(1)

        assert.deepStrictEqual(first, [
          {
            "kiln.event": "installation.created",
            "kiln.install.method": "script",
            "kiln.install.docker_installed": true,
          },
        ])
        assert.deepStrictEqual(restarted, [])
      })
    )

    it.effect("is made once for an installation its Relay names", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALLATION_ID", "kiln-production")

        yield* Effect.all([ensureInstallationId(), ensureInstallationId()], {
          concurrency: "unbounded",
        })
        const first = yield* reportedCreations(2)
        yield* ensureInstallationId()
        const restarted = yield* reportedCreations(1)

        assert.deepStrictEqual(first, [
          {
            "kiln.event": "installation.created",
            "kiln.install.method": "unknown",
          },
        ])
        assert.deepStrictEqual(restarted, [])
      })
    )

    it.effect("isn't made for an installation restored from a backup", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        vi.stubEnv("KILN_INSTALLATION_ID", "kiln-production")

        // Restored by its Relay, before the backup's database is back.
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALL_RESTORED", "true")
        yield* ensureInstallationId()
        const relayRestored = yield* reportedCreations(1)

        // Restored from a backup made before Hearth saved its ID: it has
        // accounts, and no saved ID.
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALL_RESTORED", "")
        yield* sql`
          INSERT INTO ${sql(databaseTableName("user"))}
            (id, name, email, emailVerified, createdAt, updatedAt)
          VALUES ('restored-user', 'Restored', 'restored@example.test', 1,
                  NOW(3), NOW(3))
        `
        yield* ensureInstallationId()
        const fromOldBackup = yield* reportedCreations(1)

        assert.deepStrictEqual(relayRestored, [])
        assert.deepStrictEqual(fromOldBackup, [])
      })
    )
  })
})

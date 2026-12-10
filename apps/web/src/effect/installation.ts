import { randomUUID } from "node:crypto"

import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { Clock, Effect, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { ResultSetHeader } from "mysql2/promise"

import {
  KilnInstallationIdSchema,
  kilnInstallAttributes,
  type KilnInstallReport,
} from "@workspace/contracts"

import { databaseTable, databaseTableName } from "@/lib/database-config"
import { configuredKilnInstallationId } from "@/lib/environment"
import { hearthSettings, readHearthSetting } from "@/lib/settings"

import { Database, databaseClientConfig } from "./database"
import { isDeadlock } from "./database-deadlocks"

// One installation-wide row, so its fixed ID keeps it unique: MySQL's
// (user_id, setting_key) key allows any number of NULL user IDs.
export const installationSettingId = "00000000-0000-4000-8000-000000000004"
const installationSettingKey = "kiln.installation"
// Hearth's platform backup target before it saved its own installation ID.
const legacyInstallationId = "kiln"
// Saved by the start that created the installation, until Hearth's telemetry
// reports it; see `reportInstallationCreated`.
const createdSettingId = "00000000-0000-4000-8000-000000000008"
const createdSettingKey = "kiln.installation.created"

// mysql2 returns JSON columns parsed.
const decodeInstallationSetting = Schema.decodeUnknownOption(
  Schema.Struct({ id: KilnInstallationIdSchema })
)

// Kept on globalThis because Vite reloads this module in development
// without restarting Hearth.
const loaded = globalThis as typeof globalThis & {
  kilnInstallationId?: string
}

/**
 * The ID shared by this Hearth, its database, and its Relays. It names the
 * installation in Docker labels, backup object keys, and telemetry.
 */
export function kilnInstallationId(): string {
  const id = loadedKilnInstallationId()
  if (!id) throw new Error("Hearth has not loaded its installation ID")
  return id
}

/** The installation ID, or null before Hearth has loaded it at startup. */
export function loadedKilnInstallationId(): string | null {
  return configuredKilnInstallationId() ?? loaded.kilnInstallationId ?? null
}

/**
 * Loads the installation ID before Hearth serves requests or connects to
 * Relays. `KILN_INSTALLATION_ID` wins and is saved, so the installation
 * keeps it if the variable is later removed. Otherwise Hearth keeps the ID
 * it saved, or generates one on its first start.
 */
export function loadInstallationId(): Promise<string> {
  return Effect.runPromise(
    ensureInstallationId().pipe(
      Effect.provide(MysqlClient.layer(databaseClientConfig(1)))
    )
  )
}

export const ensureInstallationId = Effect.fn("Installation.ensure")(
  function* () {
    const sql = yield* SqlClient.SqlClient
    const table = databaseTableName("setting")
    const configured = configuredKilnInstallationId()
    const now = yield* Clock.currentTimeMillis
    // The start that saved the installation's ID first created it, unless
    // the installation already has accounts: restored from a backup, or from
    // before Hearth saved its ID.
    const markCreated = Effect.gen(function* () {
      if (installationSetup().restored) return
      const accounts = yield* sql`
        SELECT 1 FROM ${sql(databaseTableName("user"))} LIMIT 1
      `
      if (accounts.length > 0) return
      yield* sql`
        INSERT IGNORE INTO ${sql(table)}
          (id, user_id, setting_key, setting_value, created_at, updated_at)
        VALUES (${createdSettingId}, NULL, ${createdSettingKey},
                ${JSON.stringify({ createdAt: now })}, ${now}, ${now})
      `
    })
    const save = sql.withTransaction(
      Effect.gen(function* () {
        if (configured) {
          const value = JSON.stringify({ id: configured })
          // The update locks a saved row first, so restarts take turns. A
          // shared lock from the insert first would let two restarts each
          // wait on the other to update it.
          yield* sql`
            UPDATE ${sql(table)}
            SET setting_value = ${value}, updated_at = ${now}
            WHERE id = ${installationSettingId}
          `
          // Concurrent first starts all insert; only one row is inserted.
          const inserted = (yield* sql`
            INSERT IGNORE INTO ${sql(table)}
              (id, user_id, setting_key, setting_value, created_at, updated_at)
            VALUES (${installationSettingId}, NULL, ${installationSettingKey},
                    ${value}, ${now}, ${now})
          `.raw) as ResultSetHeader
          if (inserted.affectedRows === 1) yield* markCreated
          return configured
        }
        const generated = randomUUID()
        // Concurrent first starts all insert; only one row survives, and
        // every start reads that one back.
        yield* sql`
          INSERT INTO ${sql(table)}
            (id, user_id, setting_key, setting_value, created_at, updated_at)
          VALUES (${installationSettingId}, NULL, ${installationSettingKey},
                  ${JSON.stringify({ id: generated })}, ${now}, ${now})
          ON DUPLICATE KEY UPDATE id = id
        `
        const rows = yield* sql<{ setting_value: unknown }>`
          SELECT setting_value FROM ${sql(table)}
          WHERE id = ${installationSettingId}
        `
        const saved = decodeInstallationSetting(rows[0]?.setting_value).pipe(
          Option.map(({ id }) => id),
          Option.getOrNull
        )
        if (!saved) {
          return yield* Effect.die(
            new Error("The saved installation ID is unreadable")
          )
        }
        if (saved === generated) {
          // An installation from before saved IDs used the fallback for its
          // platform backup settings; carry them over to the new ID.
          yield* sql`
            UPDATE IGNORE ${sql(databaseTableName("backup_policy"))}
            SET target_id = ${generated}, updated_at = ${now}
            WHERE target_kind = 'platform'
              AND target_id = ${legacyInstallationId}
          `
          yield* markCreated
        }
        return saved
      })
    )
    // Concurrent first starts with a configured ID each lock the gap where
    // its row goes, and MySQL ends one to let the other insert. Run again,
    // it finds the row.
    const id = yield* save.pipe(Effect.retry({ times: 2, while: isDeadlock }))
    loaded.kilnInstallationId = id
    return id
  }
)

/** How the Relay that installed Kiln says it was set up. */
export function installationSetup(): KilnInstallReport {
  return readHearthSetting(hearthSettings.install)
}

/** `kiln.install.*`, which Hearth's telemetry carries. */
export function installationSetupAttributes(): Record<
  string,
  string | boolean
> {
  return kilnInstallAttributes(installationSetup())
}

/**
 * Logs `installation.created` once per installation, run on Hearth's runtime
 * so its telemetry exports it: from the start that created the installation,
 * or from a later one if that start stopped first. The record is claimed
 * before the log, so a crash may lose the report but never repeat it, and
 * concurrent starts report it once.
 */
export const reportInstallationCreated = Effect.fn(
  "Installation.reportCreated"
)(function* () {
  const database = yield* Database
  const claimed = yield* database.execute(
    "installation.created.claim",
    `DELETE FROM ${databaseTable("setting")} WHERE id = ?`,
    [createdSettingId]
  )
  if (claimed.affectedRows !== 1) return
  yield* Effect.logInfo("Kiln installation created").pipe(
    Effect.annotateLogs({
      "kiln.event": "installation.created",
      ...installationSetupAttributes(),
    })
  )
})

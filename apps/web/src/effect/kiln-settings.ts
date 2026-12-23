import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import {
  kilnSetting,
  kilnSettings,
  kilnSettingToSave,
  kilnSettingValue,
  relayKilnSettings,
  relaySettingsAnswerSchema,
  type KilnSetting,
  type RelaySettingsAnswer,
} from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Layer, Result } from "effect"
import { SqlClient } from "effect/sql"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import {
  checkHearthSettings,
  savedSettings,
  startWithSavedSettings,
  takeSavedSettings,
} from "@/lib/settings"

import { Database, databaseClientConfig, makeDatabase } from "./database"

// Kiln's settings, in the installation's settings table: one row for each
// setting the installation has a value for, which Hearth and its Relays read
// in place of their environment. A secret's row is encrypted with Hearth's
// keyring. See docs/kiln-settings.md.

const purpose = (name: string) => `kiln-setting:${name}`

const stored = (setting: KilnSetting, value: string | null) =>
  value !== null && setting.kind === "secret"
    ? encryptWithKeyring(value, betterAuthSecrets(), purpose(setting.name))
    : value

const save = Effect.fnUntraced(function* (
  setting: KilnSetting,
  value: string | null
) {
  const database = yield* Database
  yield* database.execute(
    "kilnSettings.save",
    `INSERT INTO ${databaseTable("installation_setting")}
       (name, value, updated_at)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value),
                             updated_at = VALUES(updated_at)`,
    [setting.name, stored(setting, value), yield* Clock.currentTimeMillis]
  )
})

// The rows as Hearth reads them. One it can't use, a secret its keyring no
// longer opens or a value a rule now refuses, is reported and read as unset,
// so Hearth still starts and the page can set it again.
const readRows = Effect.fnUntraced(function* () {
  const database = yield* Database
  const found = yield* database.queryRows<
    RowDataPacket & { name: string; value: string | null }
  >(
    "kilnSettings.read",
    `SELECT name, value FROM ${databaseTable("installation_setting")}`
  )
  const rows = new Map<string, string | null>()
  for (const { name, value } of found) {
    const setting = kilnSetting(name)
    // One another release has, kept for it.
    if (!setting) continue
    const read = Result.try(() => {
      if (value === null) return { value, reencrypt: false }
      if (setting.kind !== "secret") {
        return { value: kilnSettingValue(name, value), reencrypt: false }
      }
      const opened = decryptWithKeyring(
        value,
        betterAuthSecrets(),
        purpose(name)
      )
      return {
        value: kilnSettingValue(name, opened.plaintext),
        reencrypt: opened.needsRotation,
      }
    })
    if (Result.isFailure(read)) {
      // Not the cause, which could quote a secret.
      console.warn(
        `Kiln's settings have a ${name} Hearth can't use, so it's left unset`
      )
      rows.set(name, null)
      continue
    }
    rows.set(name, read.success.value)
    // Under the keyring's newest secret, once an older one opened it.
    if (read.success.reencrypt) yield* save(setting, read.success.value)
  }
  return rows
})

// A setting Hearth's environment has and the table has no row for gets one,
// which is all the environment does: from then on the table's row is the
// setting, cleared or changed, whatever the environment says.
const addFromEnvironment = Effect.fnUntraced(function* () {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  for (const setting of kilnSettings) {
    // A value no reader would take isn't kept: the strict ones already
    // stopped Hearth, and the others go on falling back to their default.
    const value = Result.try(() =>
      kilnSettingValue(setting.name, process.env[setting.name])
    )
    if (Result.isFailure(value) || value.success === null) continue
    yield* database.execute(
      "kilnSettings.addFromEnvironment",
      `INSERT INTO ${databaseTable("installation_setting")}
         (name, value, updated_at)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE name = name`,
      [setting.name, stored(setting, value.success), now]
    )
  }
})

/**
 * Makes the table's rows the settings Hearth starts with, adding the ones
 * its environment has that the table doesn't.
 */
export const startKilnSettings = Effect.fn("KilnSettings.start")(function* () {
  yield* addFromEnvironment()
  startWithSavedSettings(yield* readRows())
  // The rows are Hearth's settings now, so they're checked like the
  // environment was.
  checkHearthSettings()
})

/**
 * Loads Kiln's settings from the installation's table, before the rest of
 * Hearth is loaded: parts of it, sign-in for one, read a setting as they
 * load.
 */
export function loadKilnSettings(): Promise<void> {
  return Effect.runPromise(
    startKilnSettings().pipe(
      Effect.provide(
        Layer.effect(Database)(
          Effect.map(SqlClient.SqlClient, (sql) =>
            makeDatabase(Effect.succeed(sql))
          )
        ).pipe(Layer.provide(MysqlClient.layer(databaseClientConfig(1))))
      )
    )
  )
}

/**
 * Reads the table again, after an import replaced it under Hearth. Kiln
 * stays at its address: an export's is where it was made, which may be
 * another machine's.
 */
export const reloadKilnSettings = Effect.fn("KilnSettings.reload")(
  function* () {
    const database = yield* Database
    const before = savedSettings()?.rows
    const rows = yield* readRows()
    for (const setting of kilnSettings) {
      if (!setting.installationWide) continue
      const kept = before?.get(setting.name)
      if (rows.get(setting.name) === kept) continue
      if (kept === undefined) {
        yield* database.execute(
          "kilnSettings.forget",
          `DELETE FROM ${databaseTable("installation_setting")} WHERE name = ?`,
          [setting.name]
        )
        rows.delete(setting.name)
      } else {
        yield* save(setting, kept)
        rows.set(setting.name, kept)
      }
    }
    takeSavedSettings(rows)
  }
)

/**
 * Saves one setting, or clears it back to its default with null, once the
 * setting's own rule and Hearth's startup check both take it. Answers with
 * the value as saved.
 */
export const saveKilnSetting = Effect.fn("KilnSettings.save")(function* (
  name: string,
  given: string | null
) {
  const value = yield* Effect.try({
    try: () => {
      const checked = kilnSettingToSave(name, given)
      checkHearthSettings(new Map([[name, checked]]))
      return checked
    },
    // The refusal as it was given, which names the variable.
    catch: (cause) => cause,
  })
  // Known, or its rule would have refused it.
  const setting = kilnSetting(name)!
  const rows = new Map(savedSettings()?.rows)
  // The password was for the server it was saved with.
  const host = name === "SMTP_HOST" && rows.get(name)
  const forgetPassword = Boolean(host) && host !== value
  const database = yield* Database
  yield* database.transaction("kilnSettings.save", () =>
    Effect.gen(function* () {
      yield* save(setting, value)
      if (forgetPassword) yield* save(kilnSetting("SMTP_PASSWORD")!, null)
    })
  )
  if (forgetPassword) rows.set("SMTP_PASSWORD", null)
  takeSavedSettings(rows.set(name, value))
  return value
})

/**
 * What Hearth sends a Relay: every setting Relays read, as the installation
 * has it, null for one it leaves unset.
 */
export function kilnSettingsForRelays(): Record<string, string | null> {
  const saved = savedSettings()
  // Never as unset because Hearth hasn't read them: a Relay would keep that.
  if (!saved) throw new Error("Hearth hasn't read Kiln's settings yet")
  return Object.fromEntries(
    relayKilnSettings.map(({ name }) => [name, saved.rows.get(name) ?? null])
  )
}

/** Keeps where a Relay stands, in place of what it answered before. */
export const keepRelaySettingsAnswer = Effect.fn("KilnSettings.keepAnswer")(
  function* (relayId: string, answer: RelaySettingsAnswer) {
    const database = yield* Database
    yield* database.execute(
      "kilnSettings.keepAnswer",
      `INSERT INTO ${databaseTable("relay_setting")}
         (relay_id, answer, updated_at)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE answer = VALUES(answer),
                               updated_at = VALUES(updated_at)`,
      [relayId, JSON.stringify(answer), yield* Clock.currentTimeMillis]
    )
  }
)

/** Where each Relay stands, by Relay ID, as it last answered. */
export const relaySettingsAnswers = Effect.fn("KilnSettings.answers")(
  function* () {
    const database = yield* Database
    const rows = yield* database.queryRows<
      RowDataPacket & { relay_id: string; answer: unknown }
    >(
      "kilnSettings.answers",
      `SELECT relay_id, answer FROM ${databaseTable("relay_setting")}`
    )
    const answers = new Map<string, RelaySettingsAnswer>()
    for (const row of rows) {
      // mysql2 returns JSON columns parsed, and MariaDB's as text.
      const answer = Result.try(() =>
        relaySettingsAnswerSchema.parse(
          typeof row.answer === "string" ? JSON.parse(row.answer) : row.answer
        )
      )
      // One that can't be read is replaced when the Relay next joins.
      if (Result.isSuccess(answer)) answers.set(row.relay_id, answer.success)
    }
    return answers
  }
)

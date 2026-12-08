/**
 * The installation's settings, from Kiln's Settings page: one row for each in
 * Hearth's database, which is where a setting's value lives. Hearth's
 * environment only gives a setting its first value: one with no row yet takes
 * what this container was started with, once.
 *
 * Each setting is still read as its environment variable, so Hearth puts the
 * ones it reads in its environment before anything reads a setting. The ones
 * Relays read are sent to them, and each Relay keeps its own copy.
 *
 * This module is loaded before the rest of Hearth (see `server.ts`), so it
 * imports only what reads the database. See docs/kiln-settings.md.
 */
import {
  checkedKilnSetting,
  hearthKilnSettings,
  kilnSettingEffective,
  kilnSettings,
  relayKilnSettings,
  type KilnSetting,
  type KilnSettingWrite,
} from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Effect, Predicate, Result, Schedule } from "effect"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import {
  checkHearthSettings,
  hearthSettings,
  readHearthSetting,
} from "@/lib/settings"

const purpose = "kiln-installation-setting"

/** One setting as the page shows it, for the installation. */
export interface InstallationSetting {
  readonly name: string
  /** Its value; null when unset, and always for a secret. */
  readonly value: string | null
  readonly set: boolean
  /** Hearth is still running with another value, until it restarts. */
  readonly pending: boolean
}

interface State {
  /** The table's rows by variable; null for one cleared to its default. */
  rows: Map<string, string | null>
  /** The environment Hearth's container gave it. */
  readonly started: Readonly<Record<string, string | undefined>>
}

// Kept across the development server's reloads, which would otherwise take
// the environment with the installation's settings already in it for the
// container's.
const globalState = globalThis as typeof globalThis & {
  kilnSavedSettings?: State
}
const state: State = (globalState.kilnSavedSettings ??= {
  rows: new Map(),
  started: { ...process.env },
})

/**
 * Puts the settings Hearth reads in its environment, as Hearth starts. One
 * that can't be decrypted, as after losing the keyring, is reported and left
 * unset.
 */
export async function applySavedSettings(): Promise<void> {
  state.rows = await load("starting")
  for (const setting of hearthKilnSettings) apply(setting.name)
}

/**
 * Gives each setting that has no row yet the value this container was
 * started with, if it was started with one Kiln can run with. After that the
 * row is its value, whatever the container says.
 */
export async function seedSettings(): Promise<void> {
  const now = Date.now()
  const seeds = kilnSettings.flatMap((setting) => {
    const started = state.started[setting.name]?.trim()
    if (!started || state.rows.has(setting.name)) return []
    // Checked as a save is, so no row holds what the page would refuse, and
    // kept as a save would keep it.
    const value = Result.try(() => checkedKilnSetting(setting.name, started))
    if (Result.isFailure(value)) {
      console.warn(
        `Hearth's container sets ${setting.name} to a value Kiln can't keep:`,
        value.failure instanceof Error ? value.failure.message : value.failure
      )
      return []
    }
    return value.success === null
      ? []
      : [[setting.name, stored(setting, value.success), now] as const]
  })
  for (const seed of seeds) {
    // Another Hearth of this installation may have started first.
    await databasePool.execute(
      `INSERT IGNORE INTO ${databaseTable("installation_setting")}
         (name, value, updated_at) VALUES (?, ?, ?)`,
      [...seed]
    )
  }
  if (seeds.length > 0) running(await load())
}

/**
 * Reads the settings from the database again, as after an import replaced
 * them while Hearth runs. Ones Hearth reads as it starts wait for its next
 * start.
 */
export async function refreshSavedSettings(): Promise<void> {
  running(await load())
}

// Hearth runs with these from now on, but for what it only reads as it
// starts.
function running(rows: Map<string, string | null>): void {
  state.rows = rows
  for (const setting of hearthKilnSettings) {
    if (!setting.restart) apply(setting.name)
  }
}

// What the installation has for a setting: its row, or else, until it has
// one, what Hearth's container gives one Hearth reads.
const installationValue = (setting: KilnSetting): string | null =>
  (state.rows.has(setting.name)
    ? state.rows.get(setting.name)
    : setting.hearth
      ? state.started[setting.name]?.trim()
      : null) || null

// Puts one variable as Hearth runs with it. One that's unset is unset for
// every reader, not blank.
function apply(name: string): void {
  const value = state.rows.has(name)
    ? state.rows.get(name)
    : state.started[name]
  if (value) process.env[name] = value
  else delete process.env[name]
}

/** Every setting, with the installation's value. */
export function installationSettings(): Array<InstallationSetting> {
  return kilnSettings.map((setting) => {
    const value = installationValue(setting)
    return {
      name: setting.name,
      value: setting.kind === "secret" ? null : value,
      set: value !== null,
      pending:
        setting.hearth === true &&
        kilnSettingEffective(setting, value) !==
          kilnSettingEffective(setting, process.env[setting.name]),
    }
  })
}

/**
 * The settings Relays read, as the installation has them and as a Relay is
 * sent them: each one's row, and null for one that's unset.
 */
export function installationSettingsForRelays(): Record<string, string | null> {
  return Object.fromEntries(
    relayKilnSettings.map((setting) => [
      setting.name,
      state.rows.get(setting.name) || null,
    ])
  )
}

/**
 * Checks a value before it's saved, and gives it back as it's kept. Throws,
 * naming the variable, for one Kiln couldn't run with.
 */
export function checkInstallationSetting(
  write: KilnSettingWrite
): string | null {
  const value = checkedKilnSetting(write.name, write.value)
  if (hearthKilnSettings.some((setting) => setting.name === write.name)) {
    // What a setting alone allows, Hearth's others together may not.
    checkHearthSettings({ ...process.env, [write.name]: value ?? undefined })
  }
  return value
}

/**
 * Saves one setting's row, or clears it to its default. One Hearth reads as
 * it's used takes effect now; one it reads as it starts, when it next does.
 */
export async function saveInstallationSetting(
  write: KilnSettingWrite
): Promise<void> {
  const value = checkInstallationSetting(write)
  const setting = kilnSettings.find(({ name }) => name === write.name)!
  await databasePool.execute(
    `INSERT INTO ${databaseTable("installation_setting")}
       (name, value, updated_at) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value),
                             updated_at = VALUES(updated_at)`,
    [write.name, value === null ? null : stored(setting, value), Date.now()]
  )
  state.rows.set(write.name, value)
  if (setting.hearth && !setting.restart) apply(write.name)
}

// A value as its row holds it: a secret's encrypted.
const stored = (setting: KilnSetting, value: string) =>
  setting.kind === "secret"
    ? encryptWithKeyring(value, keyring(), purpose)
    : value

async function load(when?: "starting"): Promise<Map<string, string | null>> {
  const rows = await Effect.runPromise(
    Effect.tryPromise({
      try: () =>
        databasePool.query<
          Array<RowDataPacket & { name: string; value: string | null }>
        >(`SELECT name, value FROM ${databaseTable("installation_setting")}`),
      catch: (cause) => cause,
    }).pipe(
      // MySQL can still be starting alongside Hearth, as its migrations
      // allow for.
      Effect.retry({
        schedule: Schedule.spaced("2 seconds"),
        times: when === "starting" ? 30 : 0,
        while: isUnanswered,
      }),
      Effect.map(([found]) => found),
      // Its migration hasn't run yet, on a new database or the first start
      // after an update.
      Effect.catchIf(isMissingTable, () => Effect.succeed([]))
    )
  )
  const settings = new Map<string, string | null>()
  for (const row of rows) {
    // Only Kiln's settings are taken, so nothing else Hearth starts with
    // can be set from its database.
    const setting = kilnSettings.find(({ name }) => name === row.name)
    if (!setting) continue
    settings.set(
      row.name,
      row.value !== null && setting.kind === "secret"
        ? await opened(row.name, row.value)
        : row.value
    )
  }
  return settings
}

// A secret's value from its row, or null when the keyring can't open it.
async function opened(
  name: string,
  ciphertext: string
): Promise<string | null> {
  const decrypted = Result.try(() =>
    decryptWithKeyring(ciphertext, keyring(), purpose)
  )
  if (Result.isFailure(decrypted)) {
    console.warn(
      `Hearth's keyring can't open ${name}, so it's left unset:`,
      decrypted.failure instanceof Error
        ? decrypted.failure.message
        : decrypted.failure
    )
    return null
  }
  const { needsRotation, plaintext } = decrypted.success
  if (needsRotation) await rotate(name, ciphertext, plaintext)
  return plaintext
}

// Encrypts a secret with the keyring's current key, so retiring the old one
// doesn't take the secret with it. Tried again at the next start if it
// fails, and left alone if a save replaced the row meanwhile.
async function rotate(
  name: string,
  ciphertext: string,
  plaintext: string
): Promise<void> {
  await Effect.runPromise(
    Effect.tryPromise(() =>
      databasePool.execute(
        `UPDATE ${databaseTable("installation_setting")}
            SET value = ?, updated_at = ?
          WHERE name = ? AND value = ?`,
        [
          encryptWithKeyring(plaintext, keyring(), purpose),
          Date.now(),
          name,
          ciphertext,
        ]
      )
    ).pipe(Effect.ignore)
  )
}

// MySQL answers a query it refuses with its SQL state; a connection it
// never took has none.
const isUnanswered = (cause: unknown) =>
  !Predicate.hasProperty(cause, "sqlState")

const isMissingTable = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && cause.code === "ER_NO_SUCH_TABLE"

const keyring = () => readHearthSetting(hearthSettings.betterAuthSecrets)

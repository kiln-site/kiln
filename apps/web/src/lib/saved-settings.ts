/**
 * The settings saved for this installation from Kiln's Settings page:
 * environment variables by name, encrypted with Hearth's keyring in one row
 * of the `setting` table, so Kiln's backups carry them. The ones Hearth reads
 * are put over its environment before anything reads a setting, so from then
 * on Hearth runs exactly as if its container had been started with them. The
 * ones Relays read are sent to them when they're saved, and each Relay keeps
 * its own.
 *
 * This module is loaded before the rest of Hearth (see `server.ts`), so it
 * imports only what reads the database. See docs/kiln-settings.md.
 */
import { createHash } from "node:crypto"

import {
  hearthKilnSettings,
  kilnSettingEffective,
  kilnSettings,
  withKilnSetting,
  type KilnSetting,
  type KilnSettingValue,
  type KilnSettingWrite,
} from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Effect, Predicate, Result } from "effect"
import { z } from "zod"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import {
  checkHearthSettings,
  hearthSettings,
  readHearthSetting,
} from "@/lib/settings"

const settingId = "00000000-0000-4000-8000-000000000008"
const settingKey = "kiln-environment"
const purpose = "kiln-saved-settings"

const savedSchema = z.record(z.string(), z.string())
// mysql2 returns JSON columns parsed, and MariaDB's as text.
const rowSchema = z.preprocess(
  (value) => (typeof value === "string" ? JSON.parse(value) : value),
  z.object({ ciphertext: z.string() })
)

interface State {
  /** What the page saved, by variable. */
  saved: Record<string, string>
  /** The environment Hearth's container gave it, which Reset goes back to. */
  readonly started: Readonly<Record<string, string | undefined>>
}

// Kept across the development server's reloads, which would otherwise take
// the environment with saved settings already over it for the container's.
const globalState = globalThis as typeof globalThis & {
  kilnSavedSettings?: State
}
const state: State = (globalState.kilnSavedSettings ??= {
  saved: {},
  started: { ...process.env },
})

/**
 * Puts the saved settings Hearth reads over its environment. Ones that can't
 * be decrypted, as after losing the keyring, are reported and left out, so
 * Hearth starts with what its container gives it.
 */
export async function applySavedSettings(): Promise<void> {
  const stored = await load()
  // Only Kiln's settings are taken, so nothing else Hearth starts with can
  // be set from its database.
  state.saved = Object.fromEntries(
    Object.entries(stored).filter(([name]) =>
      kilnSettings.some((setting) => setting.name === name)
    )
  )
  for (const setting of hearthKilnSettings) {
    restore(setting.name)
    const value = state.saved[setting.name]
    if (value !== undefined) process.env[setting.name] = value
  }
}

// What the installation has for a setting: what's saved, or else what
// Hearth's container gives the ones Hearth reads.
const installationValue = (setting: KilnSetting) =>
  Object.hasOwn(state.saved, setting.name)
    ? state.saved[setting.name]
    : setting.hearth
      ? state.started[setting.name]
      : undefined

/** Every setting, with the installation's value and whether it's saved. */
export function installationSettingValues(): Array<KilnSettingValue> {
  return kilnSettings.map((setting) => {
    const value = installationValue(setting)?.trim() || undefined
    return {
      name: setting.name,
      value: setting.kind === "secret" ? null : (value ?? null),
      set: value !== undefined,
      saved: Object.hasOwn(state.saved, setting.name),
      pending:
        setting.hearth === true &&
        kilnSettingEffective(setting, value) !==
          kilnSettingEffective(setting, process.env[setting.name]),
    }
  })
}

/**
 * What a setting comes to for the installation, as a Relay that's brought
 * into line with it is given.
 */
export function installationSettingEffective(name: string): string {
  const setting = kilnSettings.find((candidate) => candidate.name === name)
  if (!setting) throw new Error(`${name} isn't one of Kiln's settings`)
  return kilnSettingEffective(setting, installationValue(setting))
}

/**
 * What each setting Relays read comes to for the installation, which a
 * Relay compares its own with. A secret is given as a SHA-256 of it.
 */
export function installationSettingsForRelays(): Record<string, string> {
  return Object.fromEntries(
    kilnSettings
      .filter((setting) => setting.relay)
      .map((setting) => {
        const effective = kilnSettingEffective(
          setting,
          installationValue(setting)
        )
        return [
          setting.name,
          setting.kind === "secret"
            ? createHash("sha256").update(effective).digest("hex")
            : effective,
        ]
      })
  )
}

// The saved settings with one written, refused when Hearth couldn't start
// with it.
function checked(write: KilnSettingWrite): Record<string, string> {
  const next = withKilnSetting(kilnSettings, state.saved, write)
  checkHearthSettings({
    ...state.started,
    ...Object.fromEntries(
      Object.entries(next).filter(([name]) =>
        hearthKilnSettings.some((setting) => setting.name === name)
      )
    ),
  })
  return next
}

/** Throws, naming the variable, when Hearth couldn't start with it. */
export function checkInstallationSetting(write: KilnSettingWrite): void {
  checked(write)
}

/**
 * Saves one for the installation, or removes what's saved. One Hearth reads
 * as it's used takes effect now; one it reads as it starts, when it next
 * does.
 */
export async function saveInstallationSetting(
  write: KilnSettingWrite
): Promise<void> {
  const next = checked(write)
  const ciphertext = encryptWithKeyring(
    JSON.stringify(next),
    keyring(),
    purpose
  )
  const now = Date.now()
  await databasePool.execute(
    `INSERT INTO ${databaseTable("setting")}
       (id, user_id, setting_key, setting_value, created_at, updated_at)
     VALUES (?, NULL, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value),
                             updated_at = VALUES(updated_at)`,
    [settingId, settingKey, JSON.stringify({ ciphertext }), now, now]
  )
  state.saved = next
  const setting = hearthKilnSettings.find(({ name }) => name === write.name)
  if (!setting || setting.restart) return
  const value = next[write.name]
  if (value === undefined) restore(write.name)
  else process.env[write.name] = value
}

// The variable as Hearth's container gave it.
function restore(name: string): void {
  const value = state.started[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

async function load(): Promise<Record<string, string>> {
  const rows = await Effect.runPromise(
    Effect.tryPromise({
      try: () =>
        databasePool.query<Array<RowDataPacket & { setting_value: unknown }>>(
          `SELECT setting_value FROM ${databaseTable("setting")} WHERE id = ?`,
          [settingId]
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.map(([found]) => found),
      // A new database has no tables until its first migration.
      Effect.catchIf(isMissingTable, () => Effect.succeed([]))
    )
  )
  const row = rows[0]
  if (!row) return {}
  const saved = Result.try(() => {
    const { ciphertext } = rowSchema.parse(row.setting_value)
    return savedSchema.parse(
      JSON.parse(decryptWithKeyring(ciphertext, keyring(), purpose).plaintext)
    )
  })
  if (Result.isSuccess(saved)) return saved.success
  console.warn(
    "Hearth's saved settings can't be read, so it starts without them:",
    saved.failure instanceof Error ? saved.failure.message : saved.failure
  )
  return {}
}

const isMissingTable = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && cause.code === "ER_NO_SUCH_TABLE"

const keyring = () => readHearthSetting(hearthSettings.betterAuthSecrets)

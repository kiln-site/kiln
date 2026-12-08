import { Cause, Effect, Result } from "effect"
import { createConnection } from "mysql2/promise"
import type { RowDataPacket } from "mysql2/promise"

import { editableKilnSetting } from "@workspace/contracts"

import {
  decryptWithKeyring,
  encryptWithKeyring,
  parseSecretKeyring,
} from "../../keyring.mjs"

/**
 * Hearth's own settings saved from Kiln's Settings page
 * (docs/kiln-settings.md). They take precedence over its environment
 * variables, which only give the first value, by replacing those variables
 * in Hearth's process environment, so everything that reads one, Hearth's
 * settings and its telemetry alike, reads the saved value.
 *
 * They're loaded before any module that reads a setting runs:
 * `lib/settings.ts` imports this module, whose top-level await finishes
 * first. That read needs only what is never saved here: the database's own
 * settings and the keyring.
 */

export const savedSettingsScope = "hearth"

export function savedSettingPurpose(scope: string, name: string): string {
  return `kiln-setting:${scope}:${name}`
}

interface SavedSettingsState {
  /** The process environment as the container set it. */
  readonly container: Readonly<Record<string, string | undefined>>
  /** The values applied over it now. */
  applied: ReadonlyMap<string, string>
  /** What this process started with, for settings that apply on restart. */
  started: Readonly<Record<string, string | undefined>> | null
  /** Why saved settings were set aside, when they were. */
  error: string | null
}

// Kept on globalThis because Vite reloads this module in development
// without restarting Hearth.
const state = globalThis as typeof globalThis & {
  kilnSavedSettings?: SavedSettingsState
}

function current(): SavedSettingsState {
  state.kilnSavedSettings ??= {
    applied: new Map(),
    container: { ...process.env },
    error: null,
    started: null,
  }
  return state.kilnSavedSettings
}

/** A variable as Hearth's container set it, before any saved value. */
export function containerSetting(name: string): string | undefined {
  return current().container[name]
}

/** The container's variables with `saved` over them. */
export function environmentWith(
  saved: ReadonlyMap<string, string>
): Record<string, string | undefined> {
  return { ...current().container, ...Object.fromEntries(saved) }
}

/** The saved values Hearth runs with now. */
export function appliedSavedSettings(): ReadonlyMap<string, string> {
  // Without taking the container's variables before anything was applied.
  return state.kilnSavedSettings?.applied ?? new Map()
}

/** What a setting was when this process started. */
export function startedSetting(name: string): string | undefined {
  const saved = current()
  return (saved.started ?? process.env)[name]
}

export function savedSettingsError(): string | null {
  return current().error
}

/**
 * Applies `saved` over the container's variables, restoring a variable
 * whose saved value went away. What reads a setting sees it at once.
 */
export function applySavedSettings(saved: ReadonlyMap<string, string>): void {
  const settings = current()
  const next = environmentWith(saved)
  for (const name of new Set([...settings.applied.keys(), ...saved.keys()])) {
    const value = next[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  settings.applied = new Map(saved)
}

/**
 * Sets every saved value aside, so Hearth runs from its container's
 * variables alone, saying why.
 */
export function setSavedSettingsAside(error: string): void {
  current().error = error
  applySavedSettings(new Map())
}

/** Records what this process starts with, once. */
export function markSettingsStarted(): void {
  const settings = current()
  settings.started ??= { ...process.env }
}

/**
 * Reads Hearth's saved settings from its database and applies them. Before
 * migrations create the table there are none. Ones it can't read are set
 * aside, as ones that don't load are, so Hearth still starts to be fixed.
 */
export function loadSavedSettings(): Promise<void> {
  return Effect.runPromise(
    loadSaved.pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const failure = Cause.squash(cause)
          const message =
            failure instanceof Error ? failure.message : String(failure)
          setSavedSettingsAside(
            `Hearth started from its environment, since its saved settings couldn't be read: ${message}`
          )
          console.error("Hearth couldn't read its saved settings:", message)
        })
      )
    )
  )
}

const loadSaved = Effect.gen(function* () {
  const environment = current().container
  const text = (name: string) => environment[name]?.trim() || undefined
  const host = text("DB_HOST")
  const database = text("DB_NAME")
  const user = text("DB_USERNAME")
  if (!host || !database || !user) return
  const prefix = text("DB_TABLE_PREFIX") ?? "kiln_"
  const table = `${prefix}kiln_setting`
  if (!/^[a-z][a-z0-9_]{0,63}$/u.test(table)) return
  const keyring = yield* Effect.try(() =>
    parseSecretKeyring(environment.BETTER_AUTH_SECRETS)
  )
  const saved = yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        createConnection({
          connectTimeout: 10_000,
          database,
          host,
          password: environment.DB_PASSWORD,
          port: Number(text("DB_PORT") ?? 3306),
          user,
        }),
      catch: (cause) => cause,
    }),
    (connection) =>
      Effect.gen(function* () {
        const query = (statement: string, values: ReadonlyArray<unknown>) =>
          Effect.tryPromise({
            try: () =>
              connection.query<Array<RowDataPacket>>(statement, [...values]),
            catch: (cause) => cause,
          })
        // Every scope's secrets, to rotate them; Hearth's own, to apply.
        const [rows] = yield* query(
          `SELECT scope, name, value, secret FROM \`${table}\`
            WHERE scope = ? OR secret = 1`,
          [savedSettingsScope]
        )
        const found = new Map<string, string>()
        for (const row of rows) {
          const scope = String(row.scope)
          const name = String(row.name)
          const own = scope === savedSettingsScope
          if (own && !editableKilnSetting("hearth", name)) continue
          const value = String(row.value)
          if (Number(row.secret) !== 1) {
            found.set(name, value)
            continue
          }
          const purpose = savedSettingPurpose(scope, name)
          const decrypted = Result.try(() =>
            decryptWithKeyring(value, keyring, purpose)
          )
          // One the keyring can't open is left out, to be saved again.
          if (Result.isFailure(decrypted)) {
            console.warn(
              `Hearth couldn't decrypt the saved setting ${name} for ${scope}; save it again.`
            )
            continue
          }
          if (own) found.set(name, decrypted.success.plaintext)
          // Under the keyring's newest key, so its older ones can retire.
          if (decrypted.success.needsRotation) {
            const rotated = encryptWithKeyring(
              decrypted.success.plaintext,
              keyring,
              purpose
            )
            yield* query(
              `UPDATE \`${table}\` SET value = ?
                WHERE scope = ? AND name = ? AND value = ?`,
              [rotated, scope, name, value]
            )
          }
        }
        return found
      }),
    (connection) => Effect.promise(() => connection.end()).pipe(Effect.ignore)
  ).pipe(
    // Before the first migration, the table doesn't exist yet.
    Effect.catchIf(
      (cause) =>
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        cause.code === "ER_NO_SUCH_TABLE",
      () => Effect.succeed(null)
    )
  )
  if (saved === null) return
  current().error = null
  applySavedSettings(saved)
}).pipe(Effect.withSpan("Hearth.settings.load"))

// Tests set their own variables; Hearth's server loads what was saved.
if (!process.env.VITEST && !current().started) {
  await Effect.runPromise(
    loadSaved.pipe(
      Effect.catchCause((cause) =>
        // Hearth loads them again after migrating; until then it runs from
        // its container's variables.
        Effect.sync(() =>
          console.warn("Hearth couldn't read its saved settings yet:", cause)
        )
      )
    )
  )
}

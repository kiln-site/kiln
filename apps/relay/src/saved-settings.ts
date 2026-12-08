/**
 * The settings saved for this Relay from Kiln's Settings page: environment
 * variables by name, in `settings.json` in its data folder. They're put over
 * the Relay's environment before anything reads a setting, so from then on
 * the Relay runs exactly as if its container had been started with them. A
 * change is saved now and takes effect when the Relay next starts.
 *
 * The file's format outlives a release: one JSON object of variable names
 * to values. See docs/kiln-settings.md.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  kilnSettingEffective,
  relayKilnSettings,
  withKilnSetting,
  type KilnSettingWrite,
  type RelaySetting,
} from "@workspace/contracts"
import { Effect, Predicate, Result, Schema } from "effect"

import { loadConfig } from "./config.js"
import { writeFileAtomic } from "./effect/atomic-file.js"
import { platformInputs } from "./platform.js"

const decodeFile = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))
)

export interface SavedSettings {
  /**
   * Every setting this Relay keeps: what it runs with from its next start,
   * and whether that comes to what `installation` has for it.
   */
  readonly read: (
    installation: Readonly<Record<string, string>>
  ) => Array<RelaySetting>
  /**
   * Saves one, or removes what's saved, for the Relay's next start. Refused
   * when the Relay couldn't start with it.
   */
  readonly write: (input: KilnSettingWrite) => Effect.Effect<void, unknown>
}

/**
 * Puts the saved settings over `environment`, which the Relay then reads its
 * configuration from. A file that can't be read is reported and left out, so
 * the Relay starts with what its container gives it.
 */
export function applySavedSettings(
  environment: NodeJS.ProcessEnv = process.env
): SavedSettings {
  const started = { ...environment }
  const hostsKiln = started.KILN_RELAY_MODE?.trim() === "platform"
  const catalog = relayKilnSettings(hostsKiln)
  const path = join(
    started.KILN_RELAY_DATA_DIR?.trim() || "/data",
    "settings.json"
  )
  // Only the settings Kiln's page saves are taken from the file, so nothing
  // else the Relay starts with can be set there.
  let saved = Object.fromEntries(
    Object.entries(readFile(path)).filter(([name]) =>
      catalog.some((setting) => setting.name === name)
    )
  )
  Object.assign(environment, saved)
  const running = { ...environment }

  return {
    read: (installation) =>
      catalog.map((setting) => {
        const desired = { ...started, ...saved }[setting.name]
        const effective = kilnSettingEffective(setting, desired)
        const secret = setting.kind === "secret"
        const expected = installation[setting.name]
        return {
          name: setting.name,
          value: secret || !desired?.trim() ? null : desired.trim(),
          saved: Object.hasOwn(saved, setting.name),
          pending:
            effective !== kilnSettingEffective(setting, running[setting.name]),
          differs:
            expected !== undefined &&
            expected !== (secret ? sha256(effective) : effective),
        }
      }),
    write: Effect.fn("Relay.settings.write")(function* (
      input: KilnSettingWrite
    ) {
      const next = yield* Effect.try({
        try: () => {
          const settings = withKilnSetting(catalog, saved, input)
          const desired = { ...started, ...settings }
          loadConfig(desired)
          if (hostsKiln) platformInputs(desired)
          return settings
        },
        // The refusal as it was given, which names the variable.
        catch: (cause) => cause,
      })
      yield* writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`, 0o600)
      saved = next
    }),
  }
}

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex")

function readFile(path: string): Record<string, string> {
  const text = Result.try(() => readFileSync(path, "utf8"))
  if (Result.isFailure(text)) {
    // No file: nothing has been saved.
    if (!isMissing(text.failure)) warnUnreadable(path)
    return {}
  }
  const decoded = decodeFile(text.success)
  if (Result.isSuccess(decoded)) return { ...decoded.success }
  warnUnreadable(path)
  return {}
}

const warnUnreadable = (path: string) =>
  console.warn(
    `Saved settings in ${path} can't be read, so the Relay starts without them`
  )

const isMissing = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && cause.code === "ENOENT"

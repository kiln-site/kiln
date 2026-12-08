/**
 * The installation's settings as this Relay keeps them: environment variables
 * by name, in `settings.json` in its data folder. Hearth holds the
 * installation's settings and sends them when the Relay joins and when one
 * changes; the Relay keeps what it's sent, since it reads its settings as it
 * starts, before it can reach Hearth. They're put in the Relay's environment
 * before anything reads a setting, so from then on the Relay runs exactly as
 * if its container had been started with them.
 *
 * A setting the Relay's own container sets otherwise isn't taken until
 * Hearth says to; it's answered as a conflict instead.
 *
 * The file's format outlives a release: one JSON object of variable names to
 * values, null for one the installation leaves unset. See
 * docs/kiln-settings.md.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  checkedKilnSetting,
  kilnSettingEffective,
  relayKilnSettings,
  type RelaySettingsState,
  type RelaySettingsWrite,
} from "@workspace/contracts"
import { Effect, Predicate, Result, Schema } from "effect"

import { loadConfig } from "./config.js"
import { writeFileAtomic } from "./effect/atomic-file.js"

type Kept = Record<string, string | null>

const decodeFile = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.NullOr(Schema.String))
  )
)

export interface SavedSettings {
  /**
   * Keeps the installation's settings for the Relay's next start, and says
   * where the Relay stands with them. Refused, keeping nothing, when the
   * Relay couldn't start with them.
   */
  readonly take: (
    input: Pick<RelaySettingsWrite, "force" | "settings">
  ) => Effect.Effect<RelaySettingsState, unknown>
  /** What the Relay keeps of the installation's for one setting, if any. */
  readonly kept: (name: string) => string | null
}

/**
 * Puts the kept settings in `environment`, which the Relay then reads its
 * configuration from. A file that can't be read is reported and left out, so
 * the Relay starts with what its container gives it.
 */
export function applySavedSettings(
  environment: NodeJS.ProcessEnv = process.env
): SavedSettings {
  const started = { ...environment }
  const path = join(
    started.KILN_RELAY_DATA_DIR?.trim() || "/data",
    "settings.json"
  )
  // Only the settings Relays read are taken from the file, so nothing else
  // the Relay starts with can be set there.
  let kept: Kept = Object.fromEntries(
    Object.entries(readFile(path)).filter(([name]) =>
      relayKilnSettings.some((setting) => setting.name === name)
    )
  )
  for (const [name, value] of Object.entries(kept)) {
    // One the installation leaves unset is unset for every reader.
    if (value) environment[name] = value
    else delete environment[name]
  }
  const running = { ...environment }

  return {
    kept: (name) => kept[name] ?? null,
    take: Effect.fn("Relay.settings.take")(function* ({ force, settings }) {
      const next = { ...kept }
      const conflicts: RelaySettingsState["conflicts"] = []
      yield* Effect.try({
        try: () => {
          for (const setting of relayKilnSettings) {
            if (!Object.hasOwn(settings, setting.name)) continue
            // One the installation has no value for needs no checking,
            // even one nobody may clear.
            const sent = settings[setting.name] ?? null
            const theirs =
              sent === null ? null : checkedKilnSetting(setting.name, sent)
            const own = started[setting.name]?.trim()
            if (
              force.includes(setting.name) ||
              Object.hasOwn(kept, setting.name) ||
              !own ||
              kilnSettingEffective(setting, own) ===
                kilnSettingEffective(setting, theirs)
            ) {
              next[setting.name] = theirs
            } else {
              conflicts.push({
                name: setting.name,
                value: setting.kind === "secret" ? null : own,
              })
            }
          }
          // What a setting alone allows, others together may not.
          loadConfig(withKept(started, next))
        },
        // The refusal as it was given, which names the variable.
        catch: (cause) => cause,
      })
      if (JSON.stringify(next) !== JSON.stringify(kept)) {
        yield* writeFileAtomic(
          path,
          `${JSON.stringify(next, null, 2)}\n`,
          0o600
        )
        kept = next
      }
      const desired = withKept(started, kept)
      return {
        conflicts,
        pending: relayKilnSettings
          .filter(
            (setting) =>
              // The Relay that runs Kiln restarts for one of these itself.
              !setting.host &&
              kilnSettingEffective(setting, desired[setting.name]) !==
                kilnSettingEffective(setting, running[setting.name])
          )
          .map((setting) => setting.name),
      }
    }),
  }
}

// The environment the Relay starts with: its container's, with what it keeps
// of the installation's in place of it.
const withKept = (
  started: Readonly<Record<string, string | undefined>>,
  kept: Kept
): Record<string, string | undefined> => ({
  ...started,
  ...Object.fromEntries(
    Object.entries(kept).map(([name, value]) => [name, value ?? undefined])
  ),
})

function readFile(path: string): Kept {
  const text = Result.try(() => readFileSync(path, "utf8"))
  if (Result.isFailure(text)) {
    // No file: the Relay hasn't joined an installation yet.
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
    `The settings kept in ${path} can't be read, so the Relay starts without them`
  )

const isMissing = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && cause.code === "ENOENT"

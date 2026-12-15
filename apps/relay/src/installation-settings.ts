/**
 * The installation's settings as this Relay keeps them. Hearth's database
 * holds them and sends the ones Relays read when the Relay joins and when one
 * changes; the Relay keeps what it's sent in `settings.json` in its data
 * folder, since it reads its settings as it starts, before it can reach
 * Hearth.
 *
 * A setting the Relay's own container sets stays as the container has it,
 * and the Relay answers that it differs, until Hearth tells it to take the
 * installation's. One the installation has a single value for, as it has one
 * address, is always the installation's once the Relay has been sent it.
 * See docs/kiln-settings.md.
 *
 * The file's format outlives a release: `settings` holds each variable's
 * value, null for one the installation leaves unset, and `taken` the ones
 * taken over the container's own.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  kilnSetting,
  kilnSettingValue,
  kilnSettingsAgree,
  relayKilnSettings,
  type RelaySettingsAnswer,
  type RelaySettingsWrite,
} from "@workspace/contracts"
import { Effect, Predicate, Result, Schema } from "effect"

import { loadConfig } from "./config.js"
import { writeFileAtomic } from "./effect/atomic-file.js"

const Kept = Schema.Struct({
  settings: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  taken: Schema.Array(Schema.String),
})
type Kept = typeof Kept.Type

const decodeKept = Schema.decodeUnknownResult(Schema.fromJsonString(Kept))

type Environment = Readonly<Record<string, string | undefined>>

export interface InstallationSettings {
  /**
   * What the Relay reads its settings from: its container's environment,
   * with the installation's settings as it kept them when it started.
   */
  readonly environment: NodeJS.ProcessEnv
  /**
   * Keeps what Hearth sent for the Relay's next start, and answers where the
   * Relay stands. Refused, keeping nothing, when the Relay couldn't start
   * with it.
   */
  readonly take: (
    sent: Pick<RelaySettingsWrite, "settings" | "take">
  ) => Effect.Effect<RelaySettingsAnswer, unknown>
  /** What the Relay keeps of the installation's for one setting, if any. */
  readonly kept: (name: string) => string | null
}

/**
 * Loads the settings kept in the Relay's data folder. A file that can't be
 * read is reported and left out, so the Relay starts with what its container
 * gives it and takes the settings again when it joins Hearth.
 */
export function loadInstallationSettings(
  container: Environment = process.env
): InstallationSettings {
  const path = join(
    container.KILN_RELAY_DATA_DIR?.trim() || "/data",
    "settings.json"
  )
  let kept = readKept(path)
  const running = environmentWith(container, kept)

  return {
    environment: running,
    kept: (name) => kept.settings[name] ?? null,
    take: Effect.fn("Relay.settings.take")(function* (sent) {
      const next = yield* Effect.try({
        try: () => {
          const settings: Record<string, string | null> = {}
          for (const { name } of relayKilnSettings) {
            if (Object.hasOwn(sent.settings, name)) {
              settings[name] = kilnSettingValue(name, sent.settings[name])
            } else if (Object.hasOwn(kept.settings, name)) {
              settings[name] = kept.settings[name] ?? null
            }
          }
          const taken = relayKilnSettings
            .map(({ name }) => name)
            .filter(
              (name) => kept.taken.includes(name) || sent.take.includes(name)
            )
          // What each setting allows alone, the Relay's others may not
          // together, so it's checked as the Relay checks itself starting.
          loadConfig(environmentWith(container, { settings, taken }))
          return { settings, taken }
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
      const wanted = environmentWith(container, kept)
      return {
        differs: relayKilnSettings.flatMap((setting) => {
          const own = ownValue(container, kept, setting.name)
          return own !== undefined &&
            Object.hasOwn(kept.settings, setting.name) &&
            !kilnSettingsAgree(setting, own, kept.settings[setting.name])
            ? [
                {
                  name: setting.name,
                  value: setting.kind === "secret" ? null : own,
                },
              ]
            : []
        }),
        restart: relayKilnSettings
          .filter(
            (setting) =>
              // The Relay acts on one of these as it takes it.
              !setting.installationWide &&
              !kilnSettingsAgree(
                setting,
                wanted[setting.name],
                running[setting.name]
              )
          )
          .map(({ name }) => name),
      }
    }),
  }
}

// What the Relay's own container sets a setting to, unless the Relay was told
// to take the installation's over it.
function ownValue(
  container: Environment,
  kept: Kept,
  name: string
): string | undefined {
  return kept.taken.includes(name) || kilnSetting(name)?.installationWide
    ? undefined
    : container[name]?.trim() || undefined
}

// The container's environment with the installation's settings in it. One
// the installation leaves unset is unset for whatever reads it.
function environmentWith(
  container: Environment,
  kept: Kept
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...container }
  for (const { name } of relayKilnSettings) {
    if (
      !Object.hasOwn(kept.settings, name) ||
      ownValue(container, kept, name) !== undefined
    ) {
      continue
    }
    const value = kept.settings[name]
    if (value) environment[name] = value
    else delete environment[name]
  }
  return environment
}

function readKept(path: string): Kept {
  const none: Kept = { settings: {}, taken: [] }
  const text = Result.try(() => readFileSync(path, "utf8"))
  if (Result.isFailure(text)) {
    // No file: the Relay hasn't joined an installation yet.
    if (!isMissing(text.failure)) warnUnreadable(path)
    return none
  }
  const decoded = decodeKept(text.success)
  if (Result.isSuccess(decoded)) return decoded.success
  warnUnreadable(path)
  return none
}

const warnUnreadable = (path: string) =>
  console.warn(
    `The settings kept in ${path} can't be read, so the Relay starts without them`
  )

const isMissing = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && cause.code === "ENOENT"

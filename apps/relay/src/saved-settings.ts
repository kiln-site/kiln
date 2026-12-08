import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Cause, Data, Effect, Exit, Result, Schema } from "effect"

import {
  IGNORE_SAVED_SETTINGS,
  editableKilnSetting,
  kilnSettingsByScope,
  normalizeKilnSettingValue,
  type RelaySettingsReport,
  type RelaySettingsWrite,
} from "@workspace/contracts"

import { writeFileAtomic } from "./effect/atomic-file.js"

/**
 * The settings Hearth saved for this Relay (docs/kiln-settings.md), kept in
 * its data volume so they apply from its first moment on every start, even
 * before Hearth answers. Hearth sends all of them on every connect and
 * change; a restart applies them.
 *
 * Its container's variables only seed them: on its first start the Relay
 * keeps what they set for every editable setting, its initial values, and
 * from then on reads those instead, so a setting runs with what's saved,
 * else its initial value, else Kiln's default.
 *
 * Saved settings that no longer load, as after a change outside Kiln makes
 * them clash, are set aside for that start, as are ones the Relay failed to
 * start with: it starts from its container's variables alone, so it can
 * still reach Hearth to be fixed, and reports why. `KILN_IGNORE_SAVED_SETTINGS`
 * on its container does the same on purpose, for settings that load but lock
 * everyone out.
 */

const FILE = "settings.json"

const SavedFile = Schema.Struct({
  version: Schema.Literal(1),
  /** The Hearth client that sent them. */
  writtenBy: Schema.NullOr(Schema.String),
  settings: Schema.Record(Schema.String, Schema.String),
  /** The editable settings' values its container set on its first start. */
  initial: Schema.Record(Schema.String, Schema.String),
  /** Why the Relay failed to start with them, until they're saved again. */
  aside: Schema.NullOr(Schema.String),
})
type SavedFile = typeof SavedFile.Type
const decodeSavedFile = Schema.decodeUnknownSync(
  Schema.fromJsonString(SavedFile)
)

// Kept with the rest, but sent apart: it follows Hearth's own address.
const HEARTH_URL = "KILN_URL"

export class RelaySettingsError extends Data.TaggedError("RelaySettingsError")<{
  readonly message: string
}> {}

/** The Hearth asking, as the Relay knows it. */
export interface RelaySettingsAsker {
  readonly clientId: string
  /** The Hearth this Relay installed, whose address alone it routes. */
  readonly ownsKiln: boolean
}

const editableNames = [...kilnSettingsByScope.relay.values()]
  .filter((setting) => setting.applies !== "startup")
  .map((setting) => setting.name)

export interface RelaySavedSettings {
  /** What it holds, beside its container's variables and what it started with. */
  report(): RelaySettingsReport
  /**
   * Replaces what it holds with what `asker` sent, for its next start, once
   * they'd start beside its container's variables.
   */
  write(
    input: RelaySettingsWrite,
    asker: RelaySettingsAsker
  ): Effect.Effect<RelaySettingsReport, RelaySettingsError>
  /**
   * What the Hearth it hosts is started from: its container's variables,
   * with only Hearth's saved address over them, so no other Relay setting
   * reaches Hearth.
   */
  platformEnvironment(): NodeJS.ProcessEnv
  /**
   * Sets the saved settings aside from the next start on, after the Relay
   * failed to start with them, until they're saved again. Nothing when it
   * started without them.
   */
  setAside(reason: string): Effect.Effect<void, RelaySettingsError>
}

/**
 * Reads the saved settings and applies them to `environment`, the Relay's
 * own, once `check` finds the Relay would start with them. Run it before
 * anything reads a setting.
 */
export const openRelaySettings = Effect.fn("Relay.settings.open")(function* (
  environment: NodeJS.ProcessEnv,
  check: (environment: NodeJS.ProcessEnv) => Effect.Effect<unknown, unknown>,
  options: {
    /**
     * Whether this is the Relay itself, which keeps its container's values
     * as its initial ones on its first start. A one-off command, run in a
     * container of its own, only reads them.
     */
    readonly keepsInitial: boolean
  }
) {
  // Its container's variables, before anything saved replaces them.
  const container: Readonly<Record<string, string | undefined>> = {
    ...environment,
  }
  const directory = container.KILN_RELAY_DATA_DIR?.trim() || "/data"
  const path = join(directory, FILE)
  let saved: Record<string, string> = {}
  // The Hearth whose settings, apart from its address, are held.
  let writtenBy: string | null = null
  let initial: Record<string, string> | null = null
  let aside: string | null = null
  let error: string | null = null

  const store = (file: SavedFile) =>
    Effect.try({
      try: () => mkdirSync(directory, { recursive: true }),
      catch: (cause) => new RelaySettingsError({ message: messageOf(cause) }),
    }).pipe(
      Effect.andThen(
        writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`, 0o600)
      ),
      Effect.mapError(
        (cause) =>
          new RelaySettingsError({
            message: `The settings couldn't be saved: ${messageOf(cause)}`,
          })
      )
    )

  const read = Result.try(() => decodeSavedFile(readFileSync(path, "utf8")))
  if (Result.isSuccess(read)) {
    saved = keptOnly(read.success.settings)
    writtenBy = read.success.writtenBy
    initial = initialOnly(read.success.initial)
    aside = read.success.aside
  } else if (isMissing(read.failure)) {
    // The first start: what its container sets becomes its initial values.
    initial = initialOnly(container)
    if (options.keepsInitial) {
      const stored = yield* Effect.exit(
        store({ version: 1, writtenBy, settings: saved, initial, aside })
      )
      if (!Exit.isSuccess(stored)) {
        error = `Its initial settings couldn't be kept: ${messageOf(Cause.squash(stored.cause))}`
      }
    }
  } else {
    error = `The saved settings file couldn't be read: ${messageOf(read.failure)}`
  }
  // What it would start with: its initial values in place of its
  // container's for every editable setting, and `next` over them.
  const environmentWith = (next: Readonly<Record<string, string>>) => {
    const base: NodeJS.ProcessEnv = { ...container }
    for (const name of editableNames) delete base[name]
    const kept = { ...initial }
    // The machine's telemetry credentials go only where the machine sends
    // telemetry: a collector Hearth names gets only headers Hearth gives.
    if (telemetryEndpoints.some((name) => name in next)) {
      for (const name of telemetryHeaders) delete kept[name]
    }
    return { ...base, ...kept, ...next }
  }
  let applied = false
  if (/^(?:1|true|yes|on)$/iu.test(container[IGNORE_SAVED_SETTINGS] ?? "")) {
    error = `${IGNORE_SAVED_SETTINGS} is set, so the Relay started from its container's settings alone. Remove it once the saved ones are fixed.`
  } else if (aside !== null) {
    error = `Started from its container's settings, since it failed to start with the saved ones: ${aside}`
  } else if (error === null && initial !== null) {
    const candidate = environmentWith(saved)
    const checked = yield* Effect.exit(check(candidate))
    if (Exit.isSuccess(checked)) {
      for (const name of new Set([...editableNames, ...Object.keys(saved)])) {
        const value = candidate[name]
        if (value === undefined) delete environment[name]
        else environment[name] = value
      }
      applied = true
    } else {
      error = `Started from its container's settings, since the saved ones don't load: ${messageOf(Cause.squash(checked.cause))}`
    }
  }
  // What this start runs with.
  const active: Readonly<Record<string, string | undefined>> = {
    ...environment,
  }
  const startedHearthUrl = applied ? saved[HEARTH_URL] : undefined

  const report = (): RelaySettingsReport => {
    // What its next start runs with, unless the saved ones stay aside.
    const next =
      aside !== null || error?.startsWith(IGNORE_SAVED_SETTINGS)
        ? active
        : environmentWith(saved)
    return {
      error,
      settings: [...kilnSettingsByScope.relay.values()].map((setting) => {
        const isSecret = setting.input.kind === "secret"
        // An editable setting's initial value, or a fixed one's variable.
        const environmentValue =
          (setting.applies === "startup" || initial === null
            ? container[setting.name]
            : initial[setting.name]
          )?.trim() || null
        return {
          name: setting.name,
          environment: isSecret ? null : environmentValue,
          environmentSet: environmentValue !== null,
          saved: isSecret ? null : (saved[setting.name] ?? null),
          active: isSecret ? null : active[setting.name]?.trim() || null,
          restartPending:
            setting.applies !== "startup" &&
            (next[setting.name]?.trim() || null) !==
              (active[setting.name]?.trim() || null),
        }
      }),
    }
  }

  const settings: RelaySavedSettings = {
    report,
    platformEnvironment: () => ({
      ...container,
      ...(startedHearthUrl ? { [HEARTH_URL]: startedHearthUrl } : {}),
    }),
    write: (input, asker) =>
      Effect.gen(function* () {
        const next: Record<string, string> = {}
        // A Hearth with nothing saved here, which isn't the one whose
        // settings are held, leaves them alone.
        const keepHeld =
          Object.keys(input.settings).length === 0 &&
          writtenBy !== null &&
          writtenBy !== asker.clientId
        if (keepHeld) {
          for (const [name, value] of Object.entries(saved)) {
            if (name !== HEARTH_URL) next[name] = value
          }
        }
        for (const [name, value] of Object.entries(input.settings)) {
          const setting = editableKilnSetting("relay", name)
          if (!setting) {
            return yield* new RelaySettingsError({
              message: `${name} can't be set from Hearth`,
            })
          }
          const normalized = normalizeKilnSettingValue(setting, value)
          if ("error" in normalized) {
            return yield* new RelaySettingsError({ message: normalized.error })
          }
          next[name] = normalized.value
        }
        // Hearth's address comes only from the Hearth this Relay installed.
        const hearthUrl = asker.ownsKiln ? input.hearthUrl : saved[HEARTH_URL]
        if (hearthUrl) {
          const normalized = normalizeKilnSettingValue(
            kilnSettingsByScope.relay.get(HEARTH_URL)!,
            hearthUrl
          )
          if ("error" in normalized) {
            return yield* new RelaySettingsError({ message: normalized.error })
          }
          next[HEARTH_URL] = normalized.value
        }
        yield* check(environmentWith(next)).pipe(
          Effect.mapError(
            (cause) => new RelaySettingsError({ message: messageOf(cause) })
          )
        )
        const nextWriter = keepHeld ? writtenBy : asker.clientId
        // Sent again unchanged, as on every connect, they don't count as
        // fixed: ones it failed to start with stay aside.
        const changed = !sameSettings(next, saved)
        // A file it couldn't read keeps this start's variables as initial.
        const nextInitial = initial ?? initialOnly(container)
        yield* store({
          version: 1,
          writtenBy: nextWriter,
          settings: next,
          initial: nextInitial,
          aside: changed ? null : aside,
        })
        saved = next
        writtenBy = nextWriter
        initial = nextInitial
        if (!changed) return report()
        aside = null
        // Saved settings that load clear why the last ones couldn't, from
        // the next start on; only the container can stop ignoring them.
        if (!error?.startsWith(IGNORE_SAVED_SETTINGS)) error = null
        return report()
      }),
    setAside: (reason) =>
      applied && initial !== null
        ? store({
            version: 1,
            writtenBy,
            settings: saved,
            initial,
            aside: reason,
          })
        : Effect.void,
  }
  return settings
})

// What a saved file may hold: what Hearth can set, and Hearth's address.
function keptOnly(
  settings: Readonly<Record<string, string>>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(settings).filter(
      ([name, value]) =>
        (name === HEARTH_URL || editableKilnSetting("relay", name)) &&
        value.trim()
    )
  )
}

const telemetryEndpoints = [...kilnSettingsByScope.relay.keys()].filter(
  (name) => /^OTEL_EXPORTER_OTLP_(?:\w+_)?ENDPOINT$/u.test(name)
)
const telemetryHeaders = [...kilnSettingsByScope.relay.keys()].filter((name) =>
  /^OTEL_EXPORTER_OTLP_(?:\w+_)?HEADERS$/u.test(name)
)

function sameSettings(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>
): boolean {
  const names = Object.keys(a)
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => a[name] === b[name])
  )
}

// The editable settings' values among `environment`.
function initialOnly(
  environment: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  return Object.fromEntries(
    editableNames.flatMap((name) => {
      const value = environment[name]?.trim()
      return value ? [[name, value]] : []
    })
  )
}

function isMissing(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENOENT"
  )
}

// An error's message, with what caused it when it only names the step.
function messageOf(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause)
  const inner = (cause as { cause?: unknown }).cause
  return inner instanceof Error && inner.message !== cause.message
    ? `${cause.message}: ${inner.message}`
    : cause.message
}

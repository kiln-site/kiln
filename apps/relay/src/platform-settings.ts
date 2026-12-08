/**
 * Kiln's settings on the Relay that runs Kiln, which reaches Hearth's
 * database whether or not Hearth is up.
 *
 * `kiln-relay platform set` changes a setting without Hearth's Settings
 * page, for when one keeps people out of Hearth. The settings live in
 * Hearth's database, so the value is checked as the page checks it and
 * written to the same row, and Hearth is restarted to read it.
 *
 * `KILN_URL` is the one setting this Relay acts on as well as keeps: it
 * starts Hearth with the address and routes it there. It reads the address
 * as it starts, from what it keeps of the installation's settings, so moving
 * Kiln is the row, the kept setting, and a restart of the Relay. See
 * docs/kiln-settings.md.
 */
import {
  checkedKilnSetting,
  kilnSettings,
  type RelaySettingsWrite,
} from "@workspace/contracts"
import { Effect } from "effect"

import type { RelayConfig } from "./config.js"
import type { RelayClientRecord } from "./effect/state.js"
import { hearthTable, runHearthSql } from "./platform-backups.js"
import {
  isPlatformOwner,
  type PlatformContext,
  restartPlatformService,
} from "./platform.js"
import {
  PlatformError,
  type PlatformState,
  readPlatformState,
  withPlatformLock,
} from "./platform-state.js"
import type { SavedSettings } from "./saved-settings.js"

/**
 * The settings a Hearth of this installation sent, as the Relay that runs
 * Kiln takes them: only the Hearth it installed moves Kiln, so another's
 * `KILN_URL` is left out.
 */
export function settingsFromHearth(
  platform: PlatformState | null,
  client: Pick<RelayClientRecord, "invitationId" | "role"> | null,
  settings: RelaySettingsWrite["settings"]
): RelaySettingsWrite["settings"] {
  if (!platform || isPlatformOwner(platform, client)) return settings
  const { KILN_URL: _, ...others } = settings
  return others
}

/** Whether the settings a Hearth sent hold another address for Kiln. */
export function kilnAddressChanges(
  platform: PlatformState,
  settings: RelaySettingsWrite["settings"]
): boolean {
  const url = settings.KILN_URL
  return (
    typeof url === "string" &&
    URL.canParse(url) &&
    new URL(url).origin !== platform.hearth.url
  )
}

/**
 * Whether Kiln has to move: the installation's address isn't the one this
 * Relay runs Hearth at. If so, the address is written to Hearth's row, since
 * Hearth reads it there as it starts whatever it had saved by then, and the
 * caller restarts the Relay, which moves Kiln as it starts.
 */
export const kilnMoves = Effect.fn("Relay.platform.moves")(function* (
  config: RelayConfig,
  platform: PlatformState,
  kept: SavedSettings["kept"]
) {
  const url = kept("KILN_URL")
  if (!url || new URL(url).origin === platform.hearth.url) return false
  yield* saveHearthSetting(config, platform, "KILN_URL", url)
  return true
})

/**
 * For a database a restore just put back, which holds the address Kiln had
 * when it was backed up: the address this Relay runs Hearth at, so Hearth
 * starts where it's routed. A backup from before Kiln kept its settings has
 * no table for it, and Hearth takes the address from its container.
 */
export function addressAfterRestore(platform: PlatformState): string {
  const table = hearthTable(
    platform.database.tablePrefix ?? null,
    "installation_setting"
  )
  const row = settingStatement(table, "KILN_URL", platform.hearth.url)
    .trim()
    .replace(/;$/u, "")
    .replaceAll("'", "''")
  return `
SET @kiln_address = IF(
  (SELECT COUNT(*) FROM information_schema.tables
   WHERE table_schema = DATABASE() AND table_name = '${table}') = 1,
  '${row}', 'DO 0');
PREPARE kiln_address FROM @kiln_address;
EXECUTE kiln_address;
DEALLOCATE PREPARE kiln_address;
`
}

// The row the Settings page writes, in Hearth's database. Written under the
// installation's lock, as a restore replaces that database under it: the row
// goes in before one or after it, never into it.
const saveHearthSetting = (
  config: RelayConfig,
  platform: PlatformState,
  name: string,
  value: string | null
) =>
  withPlatformLock(
    config.dataDirectory,
    Effect.tryPromise({
      try: () =>
        runHearthSql(
          config,
          platform.installationId,
          settingStatement(
            hearthTable(
              platform.database.tablePrefix ?? null,
              "installation_setting"
            ),
            name,
            value
          )
        ),
      catch: (cause) =>
        new PlatformError({
          cause,
          reason: `${name} wasn't saved: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    })
  )

const USAGE =
  "Usage: kiln-relay platform set <NAME> [<value>]; without a value the setting is cleared, and its default applies"

export const setPlatformSetting = Effect.fn("Relay.platform.cli.set")(
  function* (
    args: ReadonlyArray<string>,
    context: PlatformContext & {
      /** Keeps a setting for the Relay's next start. */
      readonly keep: SavedSettings["take"]
      /** Restarts the Relay this command runs in, if it runs in one. */
      readonly restartRelay: Effect.Effect<unknown, unknown>
    },
    print: (text: string) => void
  ) {
    const [name, given, ...more] = args
    if (!name || more.length > 0) {
      return yield* new PlatformError({ reason: USAGE })
    }
    const { config } = context
    const state = yield* readPlatformState(config.dataDirectory)
    if (!state) {
      return yield* new PlatformError({
        reason:
          "This Relay doesn't run Kiln. Run it on the Relay that does, or change the setting on Hearth's Settings page.",
      })
    }
    // The refusal names the variable, as the page's does.
    const value = yield* Effect.try({
      try: () => checkedKilnSetting(name, given ?? null),
      catch: (cause) =>
        new PlatformError({
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    })
    const setting = kilnSettings.find((candidate) => candidate.name === name)
    if (setting?.kind === "secret" && value !== null) {
      return yield* new PlatformError({
        reason: `${name} is a secret, which Hearth encrypts as it saves it. Clear it with \`kiln-relay platform set ${name}\`, then set it on Hearth's Settings page.`,
      })
    }
    yield* saveHearthSetting(config, state, name, value)
    const saved = value === null ? `${name} is cleared` : `${name} is saved`
    if (setting?.host) {
      // The Relay reads it as it starts, and moves Kiln then.
      yield* context.keep({ force: [name], settings: { [name]: value } }).pipe(
        Effect.mapError(
          (cause) =>
            new PlatformError({
              cause,
              reason: `${saved} for Hearth, but this Relay couldn't keep it: ${cause instanceof Error ? cause.message : String(cause)}`,
            })
        )
      )
      print(`${saved}. The Relay is restarting to move Kiln there.`)
      yield* context.restartRelay.pipe(
        Effect.catch(() =>
          Effect.sync(() =>
            print(
              "It couldn't restart itself from here. Restart the Relay's container to move Kiln."
            )
          )
        )
      )
      return
    }
    if (state.phase === "maintenance") {
      print(`${saved}. Hearth is held stopped, and reads it when it starts.`)
      return
    }
    yield* restartPlatformService(context, "hearth").pipe(
      Effect.mapError(
        (cause) =>
          new PlatformError({
            cause,
            reason: `${saved}, but Hearth didn't restart to read it: ${cause.message}`,
          })
      )
    )
    print(`${saved}, and Hearth restarted to read it.`)
  }
)

// The row the Settings page writes. The name is one of the catalog's, and
// the value goes in as bytes, so nothing typed is read as SQL.
function settingStatement(
  table: string,
  name: string,
  value: string | null
): string {
  const stored =
    value === null
      ? "NULL"
      : `CONVERT(X'${Buffer.from(value, "utf8").toString("hex")}' USING utf8mb4)`
  return `INSERT INTO \`${table}\` (name, value, updated_at)
VALUES ('${name}', ${stored}, ${Date.now()})
ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at);
`
}

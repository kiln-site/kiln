/**
 * `kiln-relay platform set`: changes one of Kiln's settings without Hearth's
 * Settings page, for when a setting keeps people out of Hearth. The settings
 * live in Hearth's database, so the value is checked as the page checks it
 * and written to the same row, and Hearth is restarted to read it.
 *
 * It runs on the Relay that runs Kiln, which reaches Hearth's database
 * whether or not Hearth is up. See docs/kiln-settings.md.
 */
import { checkedKilnSetting, kilnSettings } from "@workspace/contracts"
import { Effect } from "effect"

import { hearthTable, runHearthSql } from "./platform-backups.js"
import { type PlatformContext, restartPlatformService } from "./platform.js"
import {
  PlatformError,
  readPlatformState,
  withPlatformLock,
} from "./platform-state.js"

const USAGE =
  "Usage: kiln-relay platform set <NAME> [<value>]; without a value the setting is cleared, and its default applies"

export const setPlatformSetting = Effect.fn("Relay.platform.cli.set")(
  function* (
    args: ReadonlyArray<string>,
    context: PlatformContext,
    print: (text: string) => void
  ) {
    const [name, given, ...more] = args
    if (!name || more.length > 0) {
      return yield* new PlatformError({ reason: USAGE })
    }
    const { config } = context
    if (!(yield* readPlatformState(config.dataDirectory))) {
      return yield* notInstalled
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
    // Under the installation's lock, as a restore replaces Hearth's database
    // under it: the row is written before one or after it, never into it.
    const state = yield* withPlatformLock(
      config.dataDirectory,
      Effect.gen(function* () {
        const installed = yield* readPlatformState(config.dataDirectory)
        if (!installed) return yield* notInstalled
        yield* Effect.tryPromise({
          try: () =>
            runHearthSql(
              config,
              installed.installationId,
              settingStatement(
                hearthTable(
                  installed.database.tablePrefix ?? null,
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
        return installed
      })
    )
    const saved = value === null ? `${name} is cleared` : `${name} is saved`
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

const notInstalled = new PlatformError({
  reason:
    "This Relay doesn't run Kiln. Run it on the Relay that does, or change the setting on Hearth's Settings page.",
})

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

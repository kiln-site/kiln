import {
  relayInstallationSchema,
  relaySettingsStateSchema,
  type RelaySettingsState,
  type RelaySettingsWrite,
} from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"
import { z } from "zod"

import { promiseEffect, settlePromises } from "@/effect/promise"
import { forkAppEffect } from "@/effect/runtime"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import type { RelayEndpoint } from "@/lib/relay-control-endpoint"
import type { InstallationSetting } from "@/lib/saved-settings"
import { outsideOperation } from "@/operations/current"
import { exclusive, settingsKey } from "@/operations/lanes"
import { operation, runOperation } from "@/operations/operation"

// Kiln's settings between Hearth and its Relays. Hearth sends each Relay of
// its installation the settings Relays read when it joins and when one
// changes, and keeps what the Relay answers: the settings its own container
// sets otherwise, and the ones it runs with another value of until it
// restarts.

/** One setting as the page shows it, with where the Relays stand. */
export interface KilnSettingRow extends InstallationSetting {
  /** Relays whose own containers set it otherwise, with what each has. */
  readonly conflicts: ReadonlyArray<{
    readonly relay: string
    readonly relayId: string
    readonly value: string | null
  }>
  /** Relays that run with another value of it until they restart. */
  readonly restarting: ReadonlyArray<{
    readonly relay: string
    readonly relayId: string
  }>
}

// mysql2 returns JSON columns parsed, and MariaDB's as text.
const stateColumn = z.preprocess(
  (value) => (typeof value === "string" ? JSON.parse(value) : value),
  relaySettingsStateSchema
)

/** Every setting, as the settings table and the Relays' answers have it. */
export async function kilnSettingRows(): Promise<Array<KilnSettingRow>> {
  const [settings, registry] = await Promise.all([
    import("@/lib/saved-settings"),
    import("@/lib/relay-registry"),
  ])
  const [[records], relays] = await Promise.all([
    databasePool.query<
      Array<RowDataPacket & { relay_id: string; state: unknown }>
    >(`SELECT relay_id, state FROM ${databaseTable("relay_setting")}`),
    registry.listPersistedRelays(),
  ])
  // A paused Relay takes no changes, and a removed one's answer means
  // nothing.
  const answers = relays
    .filter((relay) => relay.enabled)
    .flatMap((relay) => {
      const record = records.find(({ relay_id }) => relay_id === relay.id)
      return record ? [{ relay, state: stateColumn.parse(record.state) }] : []
    })
  return settings.installationSettings().map((setting) => ({
    ...setting,
    conflicts: answers.flatMap(({ relay, state }) =>
      state.conflicts
        .filter(({ name }) => name === setting.name)
        .map(({ value }) => ({ relay: relay.name, relayId: relay.id, value }))
    ),
    restarting: answers
      .filter(({ state }) => state.pending.includes(setting.name))
      .map(({ relay }) => ({ relay: relay.name, relayId: relay.id })),
  }))
}

/**
 * Sends Relays the installation's settings, and keeps what each answers.
 * A Relay takes the ones in `force` whatever its own container says. Only
 * this installation's Relays are sent them, since they hold a credential:
 * one paired from another installation is left out, neither taken nor
 * refused. Answers with the Relays that took them, and the ones that didn't
 * and why.
 */
export async function sendKilnSettings<Relay extends RelayEndpoint>(
  relays: ReadonlyArray<Relay>,
  input: Pick<RelaySettingsWrite, "force" | "settings">,
  subject?: string
): Promise<{
  readonly refused: Array<{ readonly relay: Relay; readonly cause: unknown }>
  readonly taken: Array<Relay>
}> {
  if (relays.length === 0) return { refused: [], taken: [] }
  const [{ relayRpc }, { kilnInstallationId }] = await Promise.all([
    import("@/lib/relay-connection"),
    import("@/effect/installation"),
  ])
  const payload: RelaySettingsWrite = {
    ...input,
    installationId: kilnInstallationId(),
  }
  const settled = await settlePromises(relays, async (relay) => {
    const { installationId } = relayInstallationSchema.parse(
      await relayRpc(relay, "relay.installation.read", {}, 10_000, subject)
    )
    if (installationId !== payload.installationId) return false
    await keep(
      relay.id,
      relaySettingsStateSchema.parse(
        await relayRpc(relay, "relay.settings.write", payload, 10_000, subject)
      )
    )
    return true
  })
  publishKilnSettings()
  return {
    refused: settled.flatMap((result) =>
      result.status === "rejected"
        ? [{ cause: result.reason, relay: result.input }]
        : []
    ),
    taken: settled.flatMap((result) =>
      result.status === "fulfilled" && result.value ? [result.input] : []
    ),
  }
}

// Sent without `force`, so the Relay keeps its own where its container sets
// one otherwise, and says so. A paused Relay takes no changes, and one that
// has gone is sent them when it's back.
const offerSettings = operation<string>()({
  name: "kiln.settings.offer",
  doing: "Sending a Relay Kiln's settings",
  locks: () => [exclusive(settingsKey)],
  run: ({ input: relayId }) =>
    promiseEffect(async () => {
      const [settings, registry, { relayConnected }] = await Promise.all([
        import("@/lib/saved-settings"),
        import("@/lib/relay-registry"),
        import("@/lib/relay-connection"),
      ])
      const relay = await registry.loadPersistedRelay(relayId)
      if (!relay?.enabled || !relayConnected(relayId)) return
      const { refused } = await sendKilnSettings([relay], {
        force: [],
        settings: settings.installationSettingsForRelays(),
      })
      if (refused[0]) throw refused[0].cause
    }),
})

/**
 * Starts sending one Relay the installation's settings, as it joins or is
 * resumed, and doesn't wait for it: it takes its turn behind a save.
 */
export function offerKilnSettings(relayId: string): void {
  outsideOperation(() =>
    forkAppEffect(
      "kiln.settings.offer",
      runOperation(offerSettings, relayId, { user: null }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Relay didn't take Kiln's settings", {
            cause,
            relayId,
          })
        )
      )
    )
  )
}

/**
 * Takes the settings from the database again and sends them on, after an
 * import replaced them while Hearth runs.
 */
export async function kilnSettingsReplaced(): Promise<void> {
  const [settings, registry, { relayConnected }] = await Promise.all([
    import("@/lib/saved-settings"),
    import("@/lib/relay-registry"),
    import("@/lib/relay-connection"),
  ])
  await settings.refreshSavedSettings()
  await sendKilnSettings(
    (await registry.listPersistedRelays()).filter(
      (relay) => relay.enabled && relayConnected(relay.id)
    ),
    { force: [], settings: settings.installationSettingsForRelays() }
  )
  publishKilnSettings()
}

/** Tells open Settings pages to read the settings again. */
export function publishKilnSettings(): void {
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["kiln-settings"],
    type: "hearth.invalidate",
  })
}

// Where a Relay stands, in place of what it answered before.
async function keep(relayId: string, state: RelaySettingsState): Promise<void> {
  await databasePool.execute(
    `INSERT INTO ${databaseTable("relay_setting")} (relay_id, state, updated_at)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE state = VALUES(state),
                             updated_at = VALUES(updated_at)`,
    [relayId, JSON.stringify(state), Date.now()]
  )
}

import {
  relaySettingsStateSchema,
  type RelaySettingsState,
  type RelaySettingsWrite,
} from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { z } from "zod"

import { settlePromises } from "@/effect/promise"
import { databasePool } from "@/lib/database"
import { databaseTable } from "@/lib/database-config"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import type { RelayEndpoint } from "@/lib/relay-control-endpoint"
import type { InstallationSetting } from "@/lib/saved-settings"

// Kiln's settings between Hearth and its Relays. Hearth sends each Relay the
// settings Relays read when it joins and when one changes, and keeps what
// the Relay answers: the settings its own container sets otherwise, and the
// ones it runs with another value of until it restarts.

type SentRelay = RelayEndpoint & { readonly enabled?: boolean }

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
 * A Relay takes the ones in `force` whatever its own container says.
 * Answers with the Relays that didn't take them, and why.
 */
export async function sendKilnSettings<Relay extends SentRelay>(
  relays: ReadonlyArray<Relay>,
  input: Pick<RelaySettingsWrite, "force" | "settings">,
  subject?: string
): Promise<Array<{ readonly relay: Relay; readonly cause: unknown }>> {
  if (relays.length === 0) return []
  const [{ relayRpc }, { kilnInstallationId }] = await Promise.all([
    import("@/lib/relay-connection"),
    import("@/effect/installation"),
  ])
  const payload: RelaySettingsWrite = {
    ...input,
    installationId: kilnInstallationId(),
  }
  const settled = await settlePromises(relays, async (relay) =>
    keep(
      relay.id,
      relaySettingsStateSchema.parse(
        await relayRpc(relay, "relay.settings.write", payload, 10_000, subject)
      )
    )
  )
  publishKilnSettings()
  return settled.flatMap((result) =>
    result.status === "rejected"
      ? [{ cause: result.reason, relay: result.input }]
      : []
  )
}

/**
 * Sends one Relay the installation's settings as it joins. It keeps its own
 * where its container sets one otherwise, and says so.
 */
export async function offerKilnSettings(relay: SentRelay): Promise<void> {
  const settings = await import("@/lib/saved-settings")
  const [refused] = await sendKilnSettings([relay], {
    force: [],
    settings: settings.installationSettingsForRelays(),
  })
  if (refused) throw refused.cause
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

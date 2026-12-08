import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import {
  editableKilnSetting,
  kilnSettingsByScope,
  normalizeKilnSettingValue,
  relayPlatformStatusSchema,
  relaySettingsReportSchema,
  type KilnSettingDefinition,
  type KilnSettingScope,
  type RelaySettingsReport,
  type RelaySettingsWrite,
} from "@workspace/contracts"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { Database } from "@/effect/database"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { PersistedRelay } from "@/lib/relay-registry"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import {
  appliedSavedSettings,
  applySavedSettings,
  containerSetting,
  environmentWith,
  savedSettingPurpose,
  savedSettingsError,
  seededSetting,
  startedSetting,
} from "@/lib/saved-settings"
import { checkHearthSettingsIn } from "@/lib/settings"
import {
  exclusive,
  hearthKey,
  partKey,
  relayKey,
  shared,
} from "@/operations/lanes"
import { inLanes, operation, signedIn } from "@/operations/operation"

// Kiln's settings, saved from its Settings page (docs/kiln-settings.md):
// Hearth's own, which it applies over its environment, and its Relays',
// which it sends each Relay to apply over its own.

export type KilnSettingsTarget =
  | { readonly scope: "hearth" }
  | { readonly scope: "relays" }
  | { readonly scope: "relay"; readonly relayId: string }

export interface KilnSettingState {
  readonly name: string
  /** Saved in Kiln for this target; null for a secret, saved or not. */
  readonly saved: string | null
  readonly savedSet: boolean
  /** One Relay's: what every Relay is given, which its own replaces. */
  readonly inherited: string | null
  readonly inheritedSet: boolean
  /** The environment variable; null for a secret, set or not. */
  readonly environment: string | null
  readonly environmentSet: boolean
  /** What runs now, when it's known and not a secret. */
  readonly active: string | null
  /** Saved, but waits for a restart. */
  readonly pendingRestart: boolean
  readonly updatedAt: number | null
}

export interface KilnSettingsRelay {
  readonly id: string
  readonly name: string
  readonly connected: boolean
  readonly hostsKiln: boolean
}

export interface KilnSettingsView {
  readonly target: KilnSettingsTarget
  readonly settings: ReadonlyArray<KilnSettingState>
  /** Why saved settings aren't in force, or why a Relay didn't answer. */
  readonly error: string | null
  /** False for a Relay that couldn't be asked what it runs. */
  readonly reachable: boolean
  readonly relays: ReadonlyArray<KilnSettingsRelay>
}

export interface KilnSettingWrite {
  readonly target: KilnSettingsTarget
  readonly name: string
  /** Null resets it, back to what the environment or a default gives. */
  readonly value: string | null
}

export interface KilnSettingWriteResult {
  /** Relays that refused it, with why. */
  readonly refused: ReadonlyArray<{
    readonly relay: string
    readonly message: string
  }>
  /** Relays that weren't connected, which get it when they connect. */
  readonly unreachable: number
  readonly applies: KilnSettingDefinition["applies"]
}

const storageScope = (target: KilnSettingsTarget): string =>
  target.scope === "relay" ? `relay:${target.relayId}` : target.scope

const settingScope = (target: KilnSettingsTarget): KilnSettingScope =>
  target.scope === "hearth" ? "hearth" : "relay"

interface SavedSetting {
  /** Null for a secret the keyring can no longer decrypt. */
  readonly value: string | null
  readonly secret: boolean
  readonly updatedAt: number
}

/**
 * Every setting saved for one storage scope, decrypted. A secret the keyring
 * can't decrypt is left out of what's sent, but still listed, so it can be
 * replaced or reset.
 */
const loadSaved = Effect.fn("KilnSettings.loadSaved")(function* (
  scope: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & {
      name: string
      value: string
      secret: number
      updated_at: number | string
    }
  >(
    "kilnSettings.load",
    `SELECT name, value, secret, updated_at FROM ${databaseTable("kiln_setting")}
      WHERE scope = ?`,
    [scope]
  )
  const saved = new Map<string, SavedSetting>()
  for (const row of rows) {
    const secret = Number(row.secret) === 1
    saved.set(row.name, {
      secret,
      updatedAt: Number(row.updated_at),
      value: secret
        ? yield* Effect.try(
            () =>
              decryptWithKeyring(
                row.value,
                betterAuthSecrets(),
                savedSettingPurpose(scope, row.name)
              ).plaintext
          ).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("A saved secret setting can't be decrypted", {
                cause,
                name: row.name,
                scope,
              }).pipe(Effect.as(null))
            )
          )
        : row.value,
    })
  }
  return saved
})

const values = (saved: ReadonlyMap<string, SavedSetting>) =>
  new Map(
    [...saved].flatMap(([name, setting]) =>
      setting.value === null ? [] : [[name, setting.value] as const]
    )
  )

/**
 * What one Relay is given: every Relay's settings with its own over them,
 * and Hearth's saved address, which the Relay that hosts it routes to.
 */
const relaySettingsFor = Effect.fn("KilnSettings.forRelay")(function* (
  relayId: string,
  replace?: { readonly name: string; readonly value: string | null }
) {
  const [every, own, hearth] = yield* Effect.all([
    loadSaved("relays"),
    loadSaved(`relay:${relayId}`),
    loadSaved("hearth"),
  ])
  const next = values(own)
  if (replace?.value === null) next.delete(replace.name)
  else if (replace) next.set(replace.name, replace.value)
  return {
    hearthUrl: hearth.get("KILN_URL")?.value ?? null,
    settings: Object.fromEntries([...values(every), ...next]),
  } satisfies RelaySettingsWrite
})

const relaySettingsLane = partKey(hearthKey, "relay-settings")
const relaySettingsLocks = (relayId: string) => [
  shared(relaySettingsLane),
  exclusive(partKey(relayKey(relayId), "settings")),
]

/**
 * Sends a Relay what it's given as it connects, in the settings' lanes so a
 * save can't land between reading them and the Relay taking them.
 */
export const syncRelaySettings = <E, R>(
  relayId: string,
  send: (settings: RelaySettingsWrite) => Effect.Effect<unknown, E, R>
) =>
  inLanes(
    "kilnSettings.syncRelay",
    "Sending a Relay its saved settings",
    relaySettingsLocks(relayId),
    relaySettingsFor(relayId).pipe(Effect.flatMap(send))
  )

const platformAdministrator = (user: AuthenticatedUser | null) =>
  signedIn(user).pipe(
    Effect.filterOrFail(
      isPlatformAdmin,
      () =>
        new Error("Only a platform administrator can change Kiln's settings")
    )
  )

type SettingsRelay = KilnSettingsRelay & { readonly endpoint: PersistedRelay }

// Every Relay, paused ones too, which still take settings while connected.
async function settingsRelays(): Promise<Array<SettingsRelay>> {
  const [{ listPersistedRelays }, connection] = await Promise.all([
    import("@/lib/relay-registry"),
    import("@/lib/relay-connection"),
  ])
  const relays = await Promise.all(
    (await listPersistedRelays()).map(async (relay) => ({
      connected: connection.relayConnected(relay.id),
      endpoint: relay,
      hostsKiln: await hostsThisHearth(relay, connection),
      id: relay.id,
      name: relay.name,
    }))
  )
  return relays.sort((left, right) => left.name.localeCompare(right.name))
}

// Whether the Relay installed this Hearth, and so routes its address.
async function hostsThisHearth(
  relay: PersistedRelay,
  connection: typeof import("@/lib/relay-connection")
): Promise<boolean> {
  if (connection.relayConnectionPlatform(relay.id) !== "relay") return false
  const status = await recoverPromise(
    async () =>
      relayPlatformStatusSchema.safeParse(
        await connection.relayRpc(relay, "relay.platform.read", {}, 10_000)
      ),
    () => null
  )
  return status?.success === true && status.data.canManage
}

async function readRelayReport(
  relay: SettingsRelay
): Promise<RelaySettingsReport> {
  const { relayRpc } = await import("@/lib/relay-connection")
  return relaySettingsReportSchema.parse(
    await relayRpc(relay.endpoint, "relay.settings.read", {}, 10_000)
  )
}

async function writeRelaySettings(
  relay: SettingsRelay,
  settings: RelaySettingsWrite,
  subject: string | undefined
): Promise<RelaySettingsReport> {
  const { relayRpc } = await import("@/lib/relay-connection")
  return relaySettingsReportSchema.parse(
    await relayRpc(
      relay.endpoint,
      "relay.settings.write",
      settings,
      15_000,
      subject
    )
  )
}

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

/** The settings page for one target. */
export const readKilnSettings = Effect.fn("KilnSettings.read")(function* (
  target: KilnSettingsTarget
) {
  const relays = yield* promiseEffect(settingsRelays)
  const listed = relays.map(({ endpoint: _endpoint, ...relay }) => relay)
  const saved = yield* loadSaved(storageScope(target))
  const definitions = [...kilnSettingsByScope[settingScope(target)].values()]

  if (target.scope === "hearth") {
    const settings = definitions.map((setting): KilnSettingState => {
      const secret = setting.input.kind === "secret"
      const own = saved.get(setting.name)
      // Once Hearth copied its environment in, an editable setting's
      // variable no longer counts.
      const environment = seededSetting(setting.name)
        ? null
        : containerSetting(setting.name)?.trim() || null
      const now = process.env[setting.name]?.trim() || null
      const started = startedSetting(setting.name)?.trim() || null
      // What the next start runs with.
      const next = own?.value ?? environment
      return {
        active: secret ? null : now,
        environment: secret ? null : environment,
        environmentSet: environment !== null,
        inherited: null,
        inheritedSet: false,
        name: setting.name,
        pendingRestart:
          setting.applies === "restart" && savedSettingsError() === null
            ? next !== started
            : false,
        saved: secret ? null : (own?.value ?? null),
        savedSet: own !== undefined,
        updatedAt: own?.updatedAt ?? null,
      }
    })
    return {
      error: savedSettingsError(),
      reachable: true,
      relays: listed,
      settings,
      target,
    } satisfies KilnSettingsView
  }

  if (target.scope === "relays") {
    return {
      error: null,
      reachable: true,
      relays: listed,
      settings: definitions.map((setting): KilnSettingState => ({
        active: null,
        environment: null,
        environmentSet: false,
        inherited: null,
        inheritedSet: false,
        name: setting.name,
        pendingRestart: false,
        saved:
          setting.input.kind === "secret"
            ? null
            : (saved.get(setting.name)?.value ?? null),
        savedSet: saved.has(setting.name),
        updatedAt: saved.get(setting.name)?.updatedAt ?? null,
      })),
      target,
    } satisfies KilnSettingsView
  }

  const relay = relays.find((candidate) => candidate.id === target.relayId)
  if (!relay) return yield* Effect.fail(new Error("Relay not found"))
  const every = yield* loadSaved("relays")
  const report = relay.connected
    ? yield* promiseEffect(() => readRelayReport(relay)).pipe(
        Effect.map((value) => ({ value, error: null })),
        Effect.catch((cause) =>
          Effect.succeed({ value: null, error: messageOf(cause) })
        )
      )
    : { value: null, error: "This Relay isn't connected." }
  const reported = new Map(
    report.value?.settings.map((setting) => [setting.name, setting]) ?? []
  )
  return {
    error: report.value?.error ?? report.error,
    reachable: report.value !== null,
    relays: listed,
    settings: definitions.map((setting): KilnSettingState => {
      const secret = setting.input.kind === "secret"
      const own = saved.get(setting.name)
      const inherited = every.get(setting.name)
      const fromRelay = reported.get(setting.name)
      const next =
        own?.value ?? inherited?.value ?? fromRelay?.environment ?? null
      return {
        active: fromRelay?.active ?? null,
        environment: fromRelay?.environment ?? null,
        environmentSet: fromRelay?.environmentSet ?? false,
        inherited: secret ? null : (inherited?.value ?? null),
        inheritedSet: inherited !== undefined,
        name: setting.name,
        pendingRestart:
          fromRelay !== undefined &&
          (secret
            ? // Only the Relay knows a secret it runs with.
              setting.applies === "restart" && fromRelay.restartPending
            : setting.applies === "restart"
              ? next !== fromRelay.active
              : // Hearth's address, which it takes from Hearth.
                setting.name === "KILN_URL" &&
                (fromRelay.saved ?? fromRelay.environment) !==
                  fromRelay.active),
        saved: secret ? null : (own?.value ?? null),
        savedSet: own !== undefined,
        updatedAt: own?.updatedAt ?? null,
      }
    }),
    target,
  } satisfies KilnSettingsView
})

const saveRow = Effect.fn("KilnSettings.save")(function* (
  scope: string,
  setting: KilnSettingDefinition,
  value: string | null,
  userId: string | null
) {
  const database = yield* Database
  if (value === null) {
    yield* database.execute(
      "kilnSettings.reset",
      `DELETE FROM ${databaseTable("kiln_setting")} WHERE scope = ? AND name = ?`,
      [scope, setting.name]
    )
    return
  }
  const secret = setting.input.kind === "secret"
  const stored = secret
    ? yield* Effect.try(() =>
        encryptWithKeyring(
          value,
          betterAuthSecrets(),
          savedSettingPurpose(scope, setting.name)
        )
      )
    : value
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "kilnSettings.save",
    `INSERT INTO ${databaseTable("kiln_setting")}
       (scope, name, value, secret, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value), secret = VALUES(secret),
                             updated_by = VALUES(updated_by),
                             updated_at = VALUES(updated_at)`,
    [scope, setting.name, stored, secret ? 1 : 0, userId, now]
  )
})

/**
 * Sends each Relay what it's given now, gathering which refused it and how
 * many weren't connected.
 */
const sendToRelays = Effect.fn("KilnSettings.sendToRelays")(function* (
  relays: ReadonlyArray<SettingsRelay>,
  subject: string | undefined
) {
  const refused: Array<{ relay: string; message: string }> = []
  let unreachable = 0
  yield* Effect.forEach(
    relays,
    (relay) =>
      Effect.gen(function* () {
        if (!relay.connected) {
          unreachable += 1
          return
        }
        const settings = yield* relaySettingsFor(relay.id)
        yield* promiseEffect(() =>
          writeRelaySettings(relay, settings, subject)
        ).pipe(
          Effect.catch((cause) =>
            Effect.sync(() => {
              refused.push({ message: messageOf(cause), relay: relay.name })
            })
          )
        )
      }),
    { concurrency: 8, discard: true }
  )
  return { refused, unreachable }
})

// Saves or resets one setting. Hearth's own apply at once, or when it
// restarts; a Relay's are sent to it, and apply when it restarts.
export const writeKilnSetting = operation<KilnSettingWrite>()({
  name: "kilnSettings.write",
  doing: "Changing Kiln's settings",
  authorize: ({ user }) => platformAdministrator(user),
  locks: ({ input }) =>
    input.target.scope === "relay"
      ? relaySettingsLocks(input.target.relayId)
      : input.target.scope === "relays" || input.name === "KILN_URL"
        ? [
            exclusive(partKey(hearthKey, "settings")),
            exclusive(relaySettingsLane),
          ]
        : [exclusive(partKey(hearthKey, "settings"))],
  run: ({ input, context: user, subject }) =>
    Effect.gen(function* () {
      const scope = settingScope(input.target)
      const setting = editableKilnSetting(scope, input.name)
      if (!setting) {
        return yield* Effect.fail(
          new Error(`${input.name} can't be changed from Kiln`)
        )
      }
      let value: string | null = null
      if (input.value !== null) {
        const normalized = normalizeKilnSettingValue(setting, input.value)
        if ("error" in normalized) {
          return yield* Effect.fail(new Error(normalized.error))
        }
        value = normalized.value
      }
      const storage = storageScope(input.target)
      const result = { applies: setting.applies, refused: [], unreachable: 0 }

      if (input.target.scope === "hearth") {
        const saved = values(yield* loadSaved(storage))
        if (value === null) saved.delete(setting.name)
        else saved.set(setting.name, value)
        yield* Effect.try({
          try: () => checkHearthSettingsIn(environmentWith(saved)),
          catch: (cause) => new Error(messageOf(cause)),
        })
        yield* saveRow(storage, setting, value, user.id)
        // What applies now does at once; the rest keeps what Hearth
        // started with until it restarts.
        const applied = new Map(appliedSavedSettings())
        if (setting.applies === "now") {
          if (value === null) applied.delete(setting.name)
          else applied.set(setting.name, value)
          applySavedSettings(applied)
        }
        if (setting.name !== "KILN_URL") return result
        // The Relay that hosts Kiln routes Hearth's address, so it follows;
        // one that's away gets it when it connects.
        const hosts = (yield* promiseEffect(settingsRelays)).filter(
          (relay) => relay.hostsKiln
        )
        return { ...result, ...(yield* sendToRelays(hosts, subject)) }
      }

      const relays = yield* promiseEffect(settingsRelays)
      if (input.target.scope === "relays") {
        yield* saveRow(storage, setting, value, user.id)
        return { ...result, ...(yield* sendToRelays(relays, subject)) }
      }

      const { relayId } = input.target
      const relay = relays.find((candidate) => candidate.id === relayId)
      if (!relay) return yield* Effect.fail(new Error("Relay not found"))
      // A connected Relay checks them against its own variables first, so
      // one it can't use isn't saved.
      if (relay.connected) {
        const settings = yield* relaySettingsFor(relay.id, {
          name: setting.name,
          value,
        })
        yield* promiseEffect(() => writeRelaySettings(relay, settings, subject))
        yield* saveRow(storage, setting, value, user.id)
        return result
      }
      yield* saveRow(storage, setting, value, user.id)
      return { ...result, unreachable: 1 }
    }) as Effect.Effect<KilnSettingWriteResult, unknown, Database>,
  audit: ({ input }) =>
    input.target.scope === "relay"
      ? {
          id: input.target.relayId,
          kind: "relay",
          relayId: input.target.relayId,
        }
      : { id: "platform", kind: "platform" },
})

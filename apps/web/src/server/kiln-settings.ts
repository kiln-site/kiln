import { createServerFn } from "@tanstack/react-start"
import {
  kilnSettingWriteSchema,
  kilnSettings,
  relaySettingsSchema,
  type KilnSettingValue,
  type KilnSettingWrite,
  type RelaySetting,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import { promiseEffect, recoverPromise, settlePromises } from "@/effect/promise"
import type { PersistedRelay } from "@/lib/relay-registry"
import { exclusive, hearthKey, partKey, relayKey } from "@/operations/lanes"
import {
  operation,
  platformAdministrator,
  runOperationPromise,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"

// Kiln's Settings page: the environment variables worth changing while Kiln
// runs, saved for the whole installation. Hearth keeps the installation's
// values and applies the ones it reads; each Relay keeps its own copy of the
// ones Relays read, and is sent a value when it's saved or when someone
// brings a Relay that differs into line. See docs/kiln-settings.md.

const syncSchema = z.object({ name: z.string().min(1).max(120) })

export interface KilnSettings {
  readonly installationId: string | null
  readonly values: ReadonlyArray<KilnSettingValue>
}

/** What one Relay has for the settings it keeps, or why it couldn't say. */
export interface KilnSettingsRelay {
  readonly error: string | null
  /** It runs this Kiln, so it keeps the settings Hearth is started with. */
  readonly host: boolean
  readonly name: string
  readonly relayId: string
  readonly settings: ReadonlyArray<RelaySetting>
}

/** A Relay that didn't take a setting, and why. */
export interface KilnSettingsSent {
  readonly failed: ReadonlyArray<string>
}

export const getKilnSettings = createServerFn({ method: "GET" }).handler(
  async (): Promise<KilnSettings> => {
    const [{ requirePlatformAdministrator }, settings, installation] =
      await Promise.all([
        import("@/server/platform-access.server"),
        import("@/lib/saved-settings"),
        import("@/effect/installation"),
      ])
    await requirePlatformAdministrator()
    return {
      installationId: installation.loadedKilnInstallationId(),
      values: settings.installationSettingValues(),
    }
  }
)

// Apart from the installation's, so a Relay that's slow to answer doesn't
// hold the page back.
export const getKilnSettingsRelays = createServerFn({ method: "GET" }).handler(
  async (): Promise<Array<KilnSettingsRelay>> => {
    const [{ requirePlatformAdministrator }, registry, { relayRpc }, settings] =
      await Promise.all([
        import("@/server/platform-access.server"),
        import("@/lib/relay-registry"),
        import("@/lib/relay-connection"),
        import("@/lib/saved-settings"),
      ])
    const user = await requirePlatformAdministrator()
    const [relays, host] = await Promise.all([
      registry.listPersistedRelays(),
      recoverPromise(kilnHost, () => null),
    ])
    const installation = settings.installationSettingsForRelays()
    return Promise.all(
      // A paused Relay takes no changes, so it isn't asked.
      relays
        .filter((relay) => relay.enabled)
        .map((relay) =>
          recoverPromise(
            async (): Promise<KilnSettingsRelay> => ({
              error: null,
              host: relay.id === host?.id,
              name: relay.name,
              relayId: relay.id,
              settings: relaySettingsSchema.parse(
                await relayRpc(
                  relay,
                  "relay.settings.read",
                  { installation },
                  5_000,
                  user.id
                )
              ),
            }),
            (cause): KilnSettingsRelay => ({
              error: reason(cause),
              host: false,
              name: relay.name,
              relayId: relay.id,
              settings: [],
            })
          )
        )
    )
  }
)

const administrator = (
  user: Parameters<typeof platformAdministrator>[0],
  name: string
) =>
  platformAdministrator(user).pipe(
    Effect.flatMap((person) =>
      promiseEffect(async () => ({ ...(await targets(name)), user: person }))
    )
  )

const settingsLocks = (context: {
  readonly host: PersistedRelay | null
  readonly relays: ReadonlyArray<PersistedRelay>
}) => [
  exclusive(partKey(hearthKey, "settings")),
  ...[...(context.host ? [context.host] : []), ...context.relays].map((relay) =>
    exclusive(partKey(relayKey(relay.id), "settings"))
  ),
]

// The variable is recorded, never its value, which may be a secret.
const settingAudit = (name: string) => ({ id: name, kind: "platform" })

const saveSetting = operation<KilnSettingWrite>()({
  name: "kiln.settings.save",
  doing: "Changing Kiln's settings",
  authorize: ({ input, user }) => administrator(user, input.name),
  locks: ({ context }) => settingsLocks(context),
  run: ({ context: { host, relays, setting }, input, subject }) =>
    promiseEffect(async (): Promise<KilnSettingsSent> => {
      if (host) {
        await send(host, input, subject)
        return { failed: [] }
      }
      const settings = await import("@/lib/saved-settings")
      settings.checkInstallationSetting(input)
      // A Relay is what checks a value only Relays read. Removing one needs
      // no check: a Relay that still has it shows as differing.
      if (
        input.value !== null &&
        setting.relay &&
        !setting.hearth &&
        relays.length === 0
      ) {
        throw new Error("No Relay is connected to take it")
      }
      const failed = await sendToEach(relays, input, subject)
      await settings.saveInstallationSetting(input)
      return { failed }
    }),
  audit: ({ input }) => settingAudit(input.name),
})

export const saveKilnSetting = createServerFn({ method: "POST" })
  .validator(kilnSettingWriteSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveSetting, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Gives every connected Relay the installation's value for one setting,
// over whatever its container or an earlier save left it with.
const syncSetting = operation<z.infer<typeof syncSchema>>()({
  name: "kiln.settings.sync",
  doing: "Changing Kiln's settings",
  authorize: ({ input, user }) => administrator(user, input.name),
  locks: ({ context }) => settingsLocks(context),
  run: ({ context: { relays, setting }, input, subject }) =>
    promiseEffect(async (): Promise<KilnSettingsSent> => {
      if (!setting.relay) throw new Error(`Relays don't read ${input.name}`)
      if (relays.length === 0) throw new Error("No Relay is connected")
      const settings = await import("@/lib/saved-settings")
      const value = settings.installationSettingEffective(input.name)
      return {
        failed: await sendToEach(relays, { name: input.name, value }, subject),
      }
    }),
  audit: ({ input }) => settingAudit(input.name),
})

export const syncKilnSetting = createServerFn({ method: "POST" })
  .validator(syncSchema)
  .handler(async ({ data }) =>
    runOperationPromise(syncSetting, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Where a setting is kept: the Relay that runs this Kiln, for one it starts
// Hearth with; otherwise Hearth, and each connected Relay if Relays read it.
async function targets(name: string) {
  const setting = kilnSettings.find((candidate) => candidate.name === name)
  if (!setting) throw new Error(`${name} isn't one of Kiln's settings`)
  const [{ listPersistedRelays }, { relayConnected }] = await Promise.all([
    import("@/lib/relay-registry"),
    import("@/lib/relay-connection"),
  ])
  const host = setting.host ? await kilnHost() : null
  const relays =
    setting.relay && !host
      ? (await listPersistedRelays()).filter(
          (relay) => relay.enabled && relayConnected(relay.id)
        )
      : []
  return { host, relays, setting }
}

/**
 * The Relay that runs this Kiln, if one does. Throws when a Relay that
 * reports Kiln's services can't say whose they are, since a setting saved in
 * the wrong place would leave Hearth at an address nothing routes.
 */
async function kilnHost(): Promise<PersistedRelay | null> {
  const [{ kilnPlatformHosts }, { loadedKilnInstallationId }, registry] =
    await Promise.all([
      import("@/server/platform-access.server"),
      import("@/effect/installation"),
      import("@/lib/relay-registry"),
    ])
  const hosts = await kilnPlatformHosts()
  const installationId = loadedKilnInstallationId()
  const own = hosts.find(
    ({ status }) =>
      status?.management === "relay" && status.installationId === installationId
  )
  if (own) return registry.activeRelay(own.relayId)
  const silent = hosts.find(({ status }) => status === null)
  if (silent) {
    throw new Error(
      `${silent.relayName} didn't say whether it runs this Kiln. Try again once it's connected.`
    )
  }
  return null
}

async function send(
  relay: PersistedRelay,
  setting: KilnSettingWrite,
  subject: string | undefined
): Promise<void> {
  const { relayRpc } = await import("@/lib/relay-connection")
  await relayRpc(relay, "relay.settings.write", setting, 10_000, subject)
}

// Sends one to each Relay and says which didn't take it. When none did, the
// value is one a Relay can't start with, or none could be reached, so the
// first refusal is thrown and nothing is saved.
async function sendToEach(
  relays: ReadonlyArray<PersistedRelay>,
  setting: KilnSettingWrite,
  subject: string | undefined
): Promise<Array<string>> {
  const settled = await settlePromises(relays, (relay) =>
    send(relay, setting, subject)
  )
  const refused = settled.flatMap((result) =>
    result.status === "rejected" ? [result] : []
  )
  if (refused.length > 0 && refused.length === settled.length) {
    throw refused[0]!.reason
  }
  return refused.map(
    ({ input, reason: cause }) => `${input.name}: ${reason(cause)}`
  )
}

const reason = (cause: unknown) =>
  cause instanceof Error ? cause.message : "It didn't answer"

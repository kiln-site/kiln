import { createServerFn } from "@tanstack/react-start"
import {
  kilnSettingWriteSchema,
  kilnSettings,
  type KilnSettingWrite,
} from "@workspace/contracts"
import { z } from "zod"

import { promiseEffect } from "@/effect/promise"
import type { PersistedRelay } from "@/lib/relay-registry"
import { exclusive, settingsKey } from "@/operations/lanes"
import {
  operation,
  platformAdministrator,
  runOperationPromise,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import type { KilnSettingRow } from "@/server/kiln-settings.server"

// Kiln's Settings page: what's worth changing while Kiln runs, kept for the
// whole installation in Hearth's database. A change is checked, sent to every
// connected Relay if Relays read it, and saved. See docs/kiln-settings.md.

export type { KilnSettingRow }

const syncSchema = z.object({ name: z.string().min(1).max(120) })

/** The Relays that didn't take a setting, each with why. */
export interface KilnSettingsSent {
  readonly failed: ReadonlyArray<string>
}

export const getKilnSettings = createServerFn({ method: "GET" }).handler(
  async (): Promise<Array<KilnSettingRow>> => {
    const [{ requirePlatformAdministrator }, { kilnSettingRows }] =
      await Promise.all([
        import("@/server/platform-access.server"),
        import("@/server/kiln-settings.server"),
      ])
    await requirePlatformAdministrator()
    return kilnSettingRows()
  }
)

export const getKilnInstallationId = createServerFn({ method: "GET" }).handler(
  async (): Promise<string | null> => {
    const [{ requirePlatformAdministrator }, installation] = await Promise.all([
      import("@/server/platform-access.server"),
      import("@/effect/installation"),
    ])
    await requirePlatformAdministrator()
    return installation.loadedKilnInstallationId()
  }
)

// The connected Relays a change to a setting is sent to, read once the
// change has its turn: one that connects after is sent the settings then.
async function connectedRelays(name: string): Promise<Array<PersistedRelay>> {
  const setting = kilnSettings.find((candidate) => candidate.name === name)
  if (!setting) throw new Error(`${name} isn't one of Kiln's settings`)
  if (!setting.relay) return []
  const [{ listPersistedRelays }, { relayConnected }] = await Promise.all([
    import("@/lib/relay-registry"),
    import("@/lib/relay-connection"),
  ])
  return (await listPersistedRelays()).filter(
    (relay) => relay.enabled && relayConnected(relay.id)
  )
}

// The variable is recorded, never its value, which may be a secret.
const settingAudit = (name: string) => ({ id: name, kind: "platform" })

const saveSetting = operation<KilnSettingWrite>()({
  name: "kiln.settings.save",
  doing: "Changing Kiln's settings",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(settingsKey)],
  run: ({ input, subject }) =>
    promiseEffect(async (): Promise<KilnSettingsSent> => {
      const [settings, relaySettings] = await Promise.all([
        import("@/lib/saved-settings"),
        import("@/server/kiln-settings.server"),
      ])
      const value = settings.checkInstallationSetting(input)
      // Relays first, each told to take it whatever its container says: one
      // refuses what it couldn't start with, and when they all do nothing
      // is saved.
      const { refused, taken } = await relaySettings.sendKilnSettings(
        await connectedRelays(input.name),
        {
          force: [input.name],
          settings: {
            ...settings.installationSettingsForRelays(),
            [input.name]: value,
          },
        },
        subject
      )
      if (refused[0] && taken.length === 0) throw refused[0].cause
      await settings.saveInstallationSetting(input)
      relaySettings.publishKilnSettings()
      return { failed: refused.map(failure) }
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

// Tells the Relays whose own containers set a setting otherwise to take the
// installation's.
const syncSetting = operation<z.infer<typeof syncSchema>>()({
  name: "kiln.settings.sync",
  doing: "Changing Kiln's settings",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(settingsKey)],
  run: ({ input, subject }) =>
    promiseEffect(async (): Promise<KilnSettingsSent> => {
      const [settings, relaySettings] = await Promise.all([
        import("@/lib/saved-settings"),
        import("@/server/kiln-settings.server"),
      ])
      const row = (await relaySettings.kilnSettingRows()).find(
        ({ name }) => name === input.name
      )
      const conflicting = (await connectedRelays(input.name)).filter((relay) =>
        row?.conflicts.some(({ relayId }) => relayId === relay.id)
      )
      if (conflicting.length === 0) {
        throw new Error("No connected Relay differs on it")
      }
      const { refused, taken } = await relaySettings.sendKilnSettings(
        conflicting,
        {
          force: [input.name],
          settings: settings.installationSettingsForRelays(),
        },
        subject
      )
      if (refused[0] && taken.length === 0) throw refused[0].cause
      return { failed: refused.map(failure) }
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

const failure = ({
  cause,
  relay,
}: {
  readonly cause: unknown
  readonly relay: PersistedRelay
}) =>
  `${relay.name}: ${cause instanceof Error ? cause.message : "It didn't answer"}`

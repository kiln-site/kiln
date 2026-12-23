import { Effect } from "effect"

import { runAppEffect } from "@/effect/runtime"
import { listAppRecordsEffect } from "@/effect/managed-apps"
import {
  nobodysUptime,
  publishUptimeChange,
  saveUptimePreferencesEffect,
  saveUptimeSettingsEffect,
  uptimeHistoryEffect,
  uptimeRecordsEffect,
  uptimeMonitorsEffect,
  uptimeOwnersEffect,
  type UptimeRecord,
} from "@/effect/uptime"
import { listUserGrants } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { grantHasPermission, isPlatformAdmin } from "@/lib/permissions"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  uptimeDefaults,
  uptimePreferenceDefaults,
  uptimeTiming,
  type AppUptime,
  type Uptime,
  type UptimeOverview,
  type UptimePreferences,
  type UptimeSettings,
} from "@/lib/uptime"
import { hasAppPermission } from "@/server/app-access"
import { resourceOperation } from "@/server/resource-operation.server"
import { exclusive, partKey } from "@/operations/lanes"
import { operation, signedIn } from "@/operations/operation"
import { checkedTooLongAgo } from "@/uptime/decisions"

/** How something stands, unless it's too long ago to tell. */
function currentState(
  record: UptimeRecord,
  intervalSeconds: number
): Pick<Uptime, "detail" | "latencyMs" | "since" | "state"> {
  return checkedTooLongAgo(record, intervalSeconds, Date.now())
    ? {
        detail: "Hearth hasn't checked it lately",
        latencyMs: null,
        since: record.checkedAt,
        state: "unknown",
      }
    : record
}

/**
 * The uptime of what this person can see, or of one instance of it: every
 * App that has a public address or opted out, and every Relay.
 */
export async function listUptimeHandler(
  user: AuthenticatedUser,
  instanceId?: string
): Promise<UptimeOverview> {
  const [
    allApps,
    appRecords,
    relayRecords,
    monitors,
    owners,
    allRelays,
    grants,
  ] = await Promise.all([
    runAppEffect("uptime.apps", listAppRecordsEffect()),
    runAppEffect("uptime.records", uptimeRecordsEffect("apps", instanceId)),
    runAppEffect("uptime.records", uptimeRecordsEffect("relays", instanceId)),
    runAppEffect("uptime.monitors", uptimeMonitorsEffect()),
    runAppEffect("uptime.owners", uptimeOwnersEffect()),
    listPersistedRelays(),
    isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
  ])
  const settingsOf = (id: string) =>
    monitors.get(id)?.settings ?? uptimeDefaults
  const ownerOf = (id: string) => owners.get(id) ?? nobodysUptime
  const asked = (id: string) => instanceId === undefined || id === instanceId
  const apps = allApps.filter(
    (app) =>
      asked(app.appId) &&
      (appRecords.get(app.appId)?.routed || !settingsOf(app.appId).enabled) &&
      hasAppPermission(user, grants, app, "app.read")
  )
  const visibleRelays = allRelays.filter(
    ({ id }) =>
      isPlatformAdmin(user) ||
      grants.some(
        (grant) =>
          grant.relayId === id &&
          grant.resourceType === "relay" &&
          grantHasPermission(grant, "relay.read")
      )
  )
  // One of Kiln's that checks someone's App isn't named to them.
  const relayNames = new Map(visibleRelays.map(({ id, name }) => [id, name]))
  const relays = visibleRelays.filter(({ id }) => asked(id))
  const history = await runAppEffect(
    "uptime.history",
    uptimeHistoryEffect([
      ...apps.map(({ appId }) => appId),
      ...relays.map(({ id }) => id),
    ])
  )
  const uptimeOf = (
    id: string,
    record: UptimeRecord | undefined,
    { intervalSeconds }: Pick<UptimePreferences, "intervalSeconds">
  ): Uptime => {
    const current = record && currentState(record, intervalSeconds)
    return {
      // Neither until its first check.
      checkedAt: record?.checkedAt || null,
      days: history.get(id)?.days ?? [],
      detail: current?.detail ?? null,
      hours: history.get(id)?.hours ?? [],
      latencyMs: current?.latencyMs ?? null,
      reached: record !== undefined && record.upAt !== null,
      since: current?.since ?? null,
      state: current?.state ?? "unknown",
    }
  }
  return {
    apps: apps
      .map((app): AppUptime => {
        const record = appRecords.get(app.appId)
        const settings = settingsOf(app.appId)
        const { ownerId, preferences } = ownerOf(app.appId)
        const { failures, intervalSeconds } = preferences
        return {
          ...uptimeOf(app.appId, record, uptimeTiming(settings, preferences)),
          app: { id: app.appId, name: app.name, relayId: app.relayId },
          canManage: hasAppPermission(user, grants, app, "app.manage"),
          preferred: { failures, intervalSeconds },
          settings,
          url: record?.url || null,
          vantages: (record?.vantages ?? []).map((vantage) => {
            const name = relayNames.get(vantage.relayId) ?? null
            const relay = allRelays.find(({ id }) => id === vantage.relayId)
            return {
              ...vantage,
              kiln:
                !vantage.self &&
                relay !== undefined &&
                relay.createdBy !== ownerId,
              name,
              relayId: name === null ? "" : vantage.relayId,
            }
          }),
        }
      })
      .sort((left, right) => left.app.name.localeCompare(right.app.name)),
    relays: relays
      .map(({ id, name }) => ({
        ...uptimeOf(id, relayRecords.get(id), uptimePreferenceDefaults),
        relay: { id, name },
      }))
      .sort((left, right) => left.relay.name.localeCompare(right.relay.name)),
  }
}

export const changeUptimeSettings = resourceOperation({
  kind: "app",
  id: (input: {
    appId: string
    relayId: string
    settings: Partial<UptimeSettings>
  }) => input.appId,
  name: "app.uptime.update",
  lock: { part: "uptime" },
  doing: "Changing how this App's uptime is checked",
  permission: () => "app.manage",
  run: async (_user, { appId, relayId, settings }) => {
    await runAppEffect(
      "uptime.saveSettings",
      saveUptimeSettingsEffect({ appId, relayId }, settings)
    )
    publishUptimeChange()
  },
})

/** Saves how someone wants the Apps they own checked, one row of theirs. */
export const changeUptimePreferences = operation<Partial<UptimePreferences>>()({
  name: "uptime.preferences.update",
  doing: "Changing how your Apps' uptime is checked",
  authorize: ({ user }) => signedIn(user),
  locks: ({ context: user }) => [
    exclusive(partKey(`user:${user.id}`, "uptime")),
  ],
  run: ({ context: user, input }) =>
    saveUptimePreferencesEffect(user.id, input).pipe(
      Effect.tap(() => Effect.sync(publishUptimeChange))
    ),
  audit: () => null,
})

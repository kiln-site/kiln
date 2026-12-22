import { runAppEffect } from "@/effect/runtime"
import { listAppRecordsEffect } from "@/effect/managed-apps"
import {
  publishUptimeChange,
  saveUptimeSettingsEffect,
  uptimeHistoryEffect,
  uptimeRecordsEffect,
  uptimeSettingsEffect,
} from "@/effect/uptime"
import { listUserGrants } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { grantHasPermission, isPlatformAdmin } from "@/lib/permissions"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  uptimeDefaults,
  type AppUptime,
  type UptimeSettings,
} from "@/lib/uptime"
import { hasAppPermission } from "@/server/app-access"
import { resourceOperation } from "@/server/resource-operation.server"

/**
 * The uptime of every App this person can see that has a public address, or
 * that opted out; or of one of them.
 */
export async function listUptimeHandler(
  user: AuthenticatedUser,
  appId?: string
): Promise<Array<AppUptime>> {
  const [apps, records, settings, relays, grants] = await Promise.all([
    runAppEffect("uptime.apps", listAppRecordsEffect()),
    runAppEffect("uptime.records", uptimeRecordsEffect()),
    runAppEffect("uptime.settings", uptimeSettingsEffect()),
    listPersistedRelays(),
    isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
  ])
  const shown = apps.filter(
    (app) =>
      (appId === undefined || app.appId === appId) &&
      (records.has(app.appId) || settings.get(app.appId)?.enabled === false) &&
      hasAppPermission(user, grants, app, "app.read")
  )
  const history = await runAppEffect(
    "uptime.history",
    uptimeHistoryEffect(shown.map((app) => app.appId))
  )
  // Checking an App from someone else's Relay doesn't tell its owner whose.
  const relayNames = new Map(
    relays.flatMap(({ id, name }) =>
      isPlatformAdmin(user) ||
      grants.some(
        (grant) =>
          grant.relayId === id &&
          grant.resourceType === "relay" &&
          grantHasPermission(grant, "relay.read")
      )
        ? [[id, name] as const]
        : []
    )
  )
  return shown
    .map((app): AppUptime => {
      const record = records.get(app.appId)
      const past = history.get(app.appId)
      return {
        app: { id: app.appId, name: app.name, relayId: app.relayId },
        canManage: hasAppPermission(user, grants, app, "app.manage"),
        // Neither until its first check.
        checkedAt: record?.checkedAt || null,
        days: past?.days ?? [],
        detail: record?.detail ?? null,
        hours: past?.hours ?? [],
        latencyMs: record?.latencyMs ?? null,
        settings: settings.get(app.appId) ?? uptimeDefaults,
        since: record?.since ?? null,
        state: record?.state ?? "unknown",
        url: record?.url || null,
        vantages: (record?.vantages ?? []).map((vantage) => {
          const name = relayNames.get(vantage.relayId) ?? null
          return {
            ...vantage,
            name,
            relayId: name === null ? "" : vantage.relayId,
          }
        }),
      }
    })
    .sort((left, right) => left.app.name.localeCompare(right.app.name))
}

export const changeUptimeSettings = resourceOperation({
  kind: "app",
  id: (input: { appId: string; relayId: string; settings: UptimeSettings }) =>
    input.appId,
  name: "app.uptime.update",
  lock: { part: "uptime" },
  doing: "Changing how this App's uptime is checked",
  permission: () => "app.manage",
  run: async (_user, { appId, settings }) => {
    await runAppEffect(
      "uptime.saveSettings",
      saveUptimeSettingsEffect(appId, settings)
    )
    publishUptimeChange()
  },
})

import { runAppEffect } from "@/effect/runtime"
import { listAppRecordsEffect } from "@/effect/managed-apps"
import {
  publishUptimeChange,
  saveUptimeSettingsEffect,
  uptimeHistoryEffect,
  uptimeRecordsEffect,
  uptimeSettingsEffect,
  type UptimeRecord,
} from "@/effect/uptime"
import { listUserGrants } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { grantHasPermission, isPlatformAdmin } from "@/lib/permissions"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  uptimeDefaults,
  type AppUptime,
  type Uptime,
  type UptimeOverview,
  type UptimeSettings,
} from "@/lib/uptime"
import { hasAppPermission } from "@/server/app-access"
import { resourceOperation } from "@/server/resource-operation.server"

// Checks this much overdue say that Hearth stopped checking, not how things
// stand.
const overdueMs = 5 * 60_000

/** How something stands, unless it's too long ago to tell. */
function currentState(
  record: UptimeRecord,
  intervalMs: number
): Pick<Uptime, "detail" | "latencyMs" | "since" | "state"> {
  const lost =
    (record.state === "up" || record.state === "down") &&
    Date.now() - record.checkedAt > intervalMs + overdueMs
  return lost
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
  const [allApps, appRecords, relayRecords, settings, allRelays, grants] =
    await Promise.all([
      runAppEffect("uptime.apps", listAppRecordsEffect()),
      runAppEffect("uptime.records", uptimeRecordsEffect("apps", instanceId)),
      runAppEffect("uptime.records", uptimeRecordsEffect("relays", instanceId)),
      runAppEffect("uptime.settings", uptimeSettingsEffect()),
      listPersistedRelays(),
      isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
    ])
  const asked = (id: string) => instanceId === undefined || id === instanceId
  const apps = allApps.filter(
    (app) =>
      asked(app.appId) &&
      (appRecords.has(app.appId) ||
        settings.get(app.appId)?.enabled === false) &&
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
  // Checking an App from someone else's Relay doesn't tell its owner whose.
  const relayNames = new Map(visibleRelays.map(({ id, name }) => [id, name]))
  const relays = visibleRelays.filter(({ id }) => asked(id))
  const history = await runAppEffect(
    "uptime.history",
    uptimeHistoryEffect([
      ...apps.map(({ appId }) => appId),
      ...relays.map(({ id }) => id),
    ])
  )
  const uptimeOf = (id: string, record: UptimeRecord | undefined): Uptime => {
    const { intervalSeconds } = settings.get(id) ?? uptimeDefaults
    const current = record && currentState(record, intervalSeconds * 1000)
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
        return {
          ...uptimeOf(app.appId, record),
          app: { id: app.appId, name: app.name, relayId: app.relayId },
          canManage: hasAppPermission(user, grants, app, "app.manage"),
          settings: settings.get(app.appId) ?? uptimeDefaults,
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
      .sort((left, right) => left.app.name.localeCompare(right.app.name)),
    relays: relays
      .map(({ id, name }) => ({
        ...uptimeOf(id, relayRecords.get(id)),
        relay: { id, name },
      }))
      .sort((left, right) => left.relay.name.localeCompare(right.relay.name)),
  }
}

export const changeUptimeSettings = resourceOperation({
  kind: "app",
  id: (input: { appId: string; relayId: string; settings: UptimeSettings }) =>
    input.appId,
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

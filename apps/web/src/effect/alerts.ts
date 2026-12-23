import { randomUUID } from "node:crypto"

import type { ResourceType } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Option } from "effect"

import type { AlertCondition } from "@/alerts/decisions"
import {
  queueAlertChange,
  queueEndedAlerts,
  queueOpenedAlert,
} from "@/effect/alert-channels"
import { Database } from "@/effect/database"
import {
  decodeNotificationContent,
  notifyUsersEffect,
  platformAdminIdsEffect,
  publishNotificationChange,
  readableResourcesEffect,
  replaceNotificationEffect,
  resolveNotificationsEffect,
  settleNotificationsEffect,
} from "@/effect/notifications"
import { readableSchedulesEffect } from "@/effect/schedule-readers"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  alertHistoryDays,
  alertPageSize,
  alertPermission,
  alertResource,
  alertScope,
  openAlertLimit,
  type AlertScope,
  type AlertSubject,
} from "@/lib/alerts"
import { databaseTable } from "@/lib/database-config"
import {
  isAlertContent,
  scheduleIdsOf,
  type AlertContent,
  type AlertKind,
  type NotificationContent,
} from "@/lib/notifications"
import { isPlatformAdmin } from "@/lib/permissions"
import { wakePollingWorker } from "@/lib/polling-worker"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import {
  notificationAudienceEffect,
  scheduleAudienceEffect,
} from "@/lib/resource-audience.server"

interface AlertRow extends RowDataPacket {
  content: unknown
  id: string
  kind: string
  opened_at: number | string
  resolved_at: number | string | null
}

const sourceKey = (alertId: string) => `alert:${alertId}`

/**
 * Has every open tab that shows alerts load them again, and channels sent
 * what's queued for them. Call it once the change is committed.
 */
export function publishAlertChange() {
  wakePollingWorker("Alerts.deliver")
  publishRealtimeChange({
    audience: { kind: "authenticated" },
    topics: ["alerts"],
    type: "hearth.invalidate",
  })
}

/** The open alerts of these kinds, by their keys. */
export const openAlertsEffect = Effect.fnUntraced(function* (
  kinds: ReadonlyArray<AlertKind>
) {
  const database = yield* Database
  const rows = yield* database.queryRows<AlertRow & { open_key: string }>(
    "alerts.open",
    `SELECT id, open_key, kind, content, opened_at, resolved_at
       FROM ${databaseTable("alert")}
      WHERE open_key IS NOT NULL
        AND kind IN (${kinds.map(() => "?").join(", ")})`,
    [...kinds]
  )
  return new Map(
    rows.flatMap((row) => {
      const content = alertContent(row)
      return content ? [[row.open_key, content] as const] : []
    })
  )
})

/**
 * Whoever was told of any of these alerts that are open, by their keys. One
 * who turned the kind off has it too, but cleared from the start.
 */
const toldOfEffect = Effect.fnUntraced(function* (keys: ReadonlyArray<string>) {
  if (!keys.length) return new Set<string>()
  const database = yield* Database
  const rows = yield* database.queryRows<RowDataPacket & { user_id: string }>(
    "alerts.toldOf",
    `SELECT DISTINCT notification.user_id
       FROM ${databaseTable("alert")} alert
       JOIN ${databaseTable("notification")} notification
         ON notification.source_key = CONCAT('alert:', alert.id)
      WHERE alert.open_key IN (${keys.map(() => "?").join(", ")})
        AND (notification.dismissed_at IS NULL
          OR notification.dismissed_at > notification.created_at)`,
    [...keys]
  )
  return new Set(rows.map((row) => row.user_id))
})

/** Opens an alert and tells whoever should hear of it. */
export const openAlertEffect = Effect.fn("alerts.open")(function* (
  condition: AlertCondition
) {
  const { actorUserId, key, since, subject, toldBy } = condition
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const openedAt = Math.min(since ?? now, now)
  const alertId = randomUUID()
  yield* Effect.annotateCurrentSpan({
    "kiln.alert.id": alertId,
    "kiln.alert.kind": subject.kind,
  })
  const content: AlertContent = {
    ...subject,
    alertId,
    openedAt,
    resolvedAt: null,
  }
  const know = yield* toldOfEffect(toldBy ?? [])
  const wanted = (yield* alertAudienceEffect(content)).filter(
    (userId) => !know.has(userId)
  )
  const { kind, ...data } = subject
  const scope = alertScope(subject)
  const resource = alertResource(subject)
  const told = yield* database.transaction("alerts.open", (tx) =>
    Effect.gen(function* () {
      const opened = yield* tx.execute(
        // Hearth's connections count rows found, so an `ON DUPLICATE KEY`
        // that changed nothing would look as if it had opened another.
        `INSERT IGNORE INTO ${databaseTable("alert")}
           (id, alert_key, open_key, scope, kind, relay_id, resource_id,
            content, opened_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          alertId,
          key,
          key,
          scope,
          kind,
          resource?.relayId ?? null,
          resource?.id ?? null,
          JSON.stringify(data),
          openedAt,
        ]
      )
      if (opened.affectedRows !== 1) return 0
      yield* queueOpenedAlert(tx, content, toldBy ?? [])
      return yield* notifyUsersEffect(wanted, sourceKey(alertId), content, {
        actorUserId,
      })
    })
  )
  publishAlertChange()
  if (told) publishNotificationChange(wanted)
})

/** Keeps what an open alert says current, without making it news. */
export const updateAlertEffect = Effect.fn("alerts.update")(function* (
  alert: AlertContent,
  subject: AlertSubject
) {
  const { alertId, openedAt, resolvedAt } = alert
  const scope = alertScope(subject)
  const { kind: _kind, ...data } = subject
  const database = yield* Database
  yield* database.transaction("alerts.update", (tx) =>
    Effect.gen(function* () {
      yield* tx.execute(
        `UPDATE ${databaseTable("alert")} SET content = ?, scope = ?
          WHERE id = ?`,
        [JSON.stringify(data), scope, alertId]
      )
      // As a schedule that now runs elsewhere: what it says from here on isn't
      // for channels that only get the other scope's.
      if (scope !== alertScope(alert))
        yield* queueEndedAlerts(tx, [alertId], scope)
      yield* queueAlertChange(
        tx,
        { ...subject, alertId, openedAt, resolvedAt },
        null
      )
    })
  )
  publishAlertChange()
})

/**
 * Ends an alert. Those told of it hear that it recovered, for the kinds
 * whose recovery is news; otherwise what they have is cleared.
 */
export const endAlertEffect = Effect.fn("alerts.end")(function* (
  alert: AlertContent,
  recovered: boolean
) {
  yield* Effect.annotateCurrentSpan({
    "kiln.alert.id": alert.alertId,
    "kiln.alert.kind": alert.kind,
    "kiln.alert.recovered": recovered,
  })
  const database = yield* Database
  const resolvedAt = yield* Clock.currentTimeMillis
  // Only opening it tells anyone, so who was told doesn't change meanwhile. One
  // who turned the kind off has it too, but cleared from the start.
  const rows = yield* database.queryRows<RowDataPacket & { user_id: string }>(
    "alerts.told",
    `SELECT user_id FROM ${databaseTable("notification")}
      WHERE source_key = ?
        AND (dismissed_at IS NULL OR dismissed_at > created_at)`,
    [sourceKey(alert.alertId)]
  )
  const told = new Set(rows.map((row) => row.user_id))
  const same = (content: NotificationContent) =>
    isAlertContent(content) && content.alertId === alert.alertId
  const hears =
    told.size && recovered && recoveryIsNews.has(alert.kind)
      ? (yield* alertAudienceEffect(alert)).filter((id) => told.has(id))
      : []
  // Together, or an alert that ended would stay in people's inboxes when
  // Hearth stops in between: nothing looks at one again once it's over.
  const changed = yield* database.transaction("alerts.end", (tx) =>
    Effect.gen(function* () {
      yield* tx.execute(
        `UPDATE ${databaseTable("alert")}
            SET open_key = NULL, resolved_at = ?
          WHERE id = ? AND open_key IS NOT NULL`,
        [resolvedAt, alert.alertId]
      )
      yield* queueAlertChange(
        tx,
        { ...alert, resolvedAt },
        recovered ? "recovered" : "ended"
      )
      const replaced = yield* Effect.filter(hears, (userId) =>
        replaceNotificationEffect(
          userId,
          alert.kind,
          () => ({ ...alert, resolvedAt }),
          {
            matches: same,
            settles: same,
            sourceKey: `${sourceKey(alert.alertId)}:resolved`,
          }
        )
      )
      const settled = yield* settleNotificationsEffect(
        [...told].filter((userId) => !hears.includes(userId)),
        alert.kind,
        same
      )
      return [...replaced, ...settled]
    })
  )
  publishAlertChange()
  publishNotificationChange(changed)
})

// The clocks of what saw it and of Hearth never quite agree.
const pastAlertSlackMs = 2 * 60_000
// As with pushes: what ended longer ago is only for the record.
const pastAlertNewsMs = 60 * 60_000

/**
 * Records an alert that opened and ended without Hearth, as while it was
 * down, unless one of its kind says so already. Whoever should hear of it is
 * told that it's over.
 */
export const recordPastAlertEffect = Effect.fn("alerts.recordPast")(function* (
  subject: AlertSubject,
  {
    id: alertId,
    openedAt,
    resolvedAt,
  }: {
    readonly id: string
    readonly openedAt: number
    readonly resolvedAt: number
  }
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const content: AlertContent = { ...subject, alertId, openedAt, resolvedAt }
  const { kind, ...data } = subject
  const resource = alertResource(subject)
  const wanted =
    now - resolvedAt < pastAlertNewsMs
      ? yield* alertAudienceEffect(content)
      : []
  const table = databaseTable("alert")
  const recorded = yield* database.transaction("alerts.recordPast", (tx) =>
    Effect.gen(function* () {
      const [known] = yield* tx.queryRows<RowDataPacket>(
        `SELECT 1 FROM ${table}
          WHERE id = ? OR (kind = ? AND opened_at <= ?
            AND (resolved_at IS NULL OR resolved_at >= ?))
          LIMIT 1`,
        [alertId, kind, resolvedAt + pastAlertSlackMs, openedAt]
      )
      if (known) return false
      yield* tx.execute(
        `INSERT INTO ${table}
           (id, alert_key, open_key, scope, kind, relay_id, resource_id,
            content, opened_at, resolved_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        [
          alertId,
          kind,
          alertScope(subject),
          kind,
          resource?.relayId ?? null,
          resource?.id ?? null,
          JSON.stringify(data),
          openedAt,
          resolvedAt,
        ]
      )
      yield* notifyUsersEffect(wanted, sourceKey(alertId), content)
      return true
    })
  )
  if (!recorded) return
  publishAlertChange()
  publishNotificationChange(wanted)
})

/** A deployment, backup or schedule that works again says so for itself. */
const recoveryIsNews: ReadonlySet<AlertKind> = new Set([
  "instance.unhealthy",
  "instance.unreachable",
  "kiln.unreachable",
  "relay.disk-low",
  "relay.memory-low",
  "relay.offline",
])

// Those who can see what it's about, or who run Kiln, and want to hear.
const alertAudienceEffect = Effect.fnUntraced(function* (
  content: AlertContent
) {
  if (content.kind === "schedule.failed")
    return yield* scheduleAudienceEffect(content.scheduleId)
  const resource = alertResource(content)
  if (!resource) return yield* platformAdminIdsEffect()
  const { id, relayId, type } = resource
  // An App's deployments have a notification of their own.
  if (content.kind === "instance.deploy-failed" && type === "app") return []
  return yield* notificationAudienceEffect(
    { relayId, resourceId: id, resourceType: type },
    alertPermission(content.kind, type),
    content.kind
  )
})

export interface AlertsQuery {
  /** After this one, for the next page of ended ones. */
  before?: Pick<AlertContent, "alertId" | "openedAt"> | undefined
  scope?: AlertScope | undefined
  state: "open" | "resolved"
}

/** The alerts this person can see, newest first. */
export const listAlertsEffect = Effect.fn("alerts.list")(function* (
  user: AuthenticatedUser,
  { before, scope, state }: AlertsQuery
) {
  const database = yield* Database
  const readable = isPlatformAdmin(user)
    ? null
    : yield* readableResourcesEffect(user.id)
  if (readable && !readable.relayIds.length && !readable.resourceIds.length)
    return []
  const oneOf = (column: string, ids: ReadonlyArray<string>) =>
    ids.length ? [`${column} IN (${ids.map(() => "?").join(", ")})`] : []
  const limit = state === "open" ? openAlertLimit : alertPageSize
  const pageEffect = (
    after: AlertsQuery["before"],
    scope: AlertScope | undefined
  ) =>
    database.queryRows<AlertRow>(
      "alerts.list",
      `SELECT id, kind, content, opened_at, resolved_at
         FROM ${databaseTable("alert")}
        WHERE ${[
          state === "open" ? "open_key IS NOT NULL" : "resolved_at IS NOT NULL",
          ...(scope ? ["scope = ?"] : []),
          ...(after ? ["(opened_at < ? OR (opened_at = ? AND id < ?))"] : []),
          ...(readable
            ? [
                `(${[
                  ...oneOf("relay_id", readable.relayIds),
                  ...oneOf("resource_id", readable.resourceIds),
                  // Whose these are takes more than an ID to tell.
                  "kind = 'schedule.failed'",
                ].join(" OR ")})`,
              ]
            : []),
        ].join(" AND ")}
        ORDER BY opened_at DESC, id DESC
        LIMIT ${limit}`,
      [
        ...(scope ? [scope] : []),
        ...(after ? [after.openedAt, after.openedAt, after.alertId] : []),
        ...(readable ? [...readable.relayIds, ...readable.resourceIds] : []),
      ]
    )
  const visibleEffect = Effect.fnUntraced(function* (
    scope: AlertScope | undefined
  ) {
    const alerts: Array<AlertContent> = []
    let after = before
    // A page says there are more by being full, so what this person can't see
    // doesn't count towards one.
    while (alerts.length < limit) {
      const rows = yield* pageEffect(after, scope)
      const found = rows.flatMap((row) => alertContent(row) ?? [])
      const schedules = readable
        ? yield* readableSchedulesEffect(user, scheduleIdsOf(found))
        : null
      for (const alert of found) {
        const resource = alertResource(alert)
        if (
          !readable ||
          (alert.kind === "schedule.failed" &&
            schedules?.has(alert.scheduleId)) ||
          (resource &&
            readable.holds(
              resource,
              alertPermission(alert.kind, resource.type)
            ))
        )
          alerts.push(alert)
      }
      const last = rows.at(-1)
      if (!last || rows.length < limit) break
      after = { alertId: last.id, openedAt: Number(last.opened_at) }
    }
    return alerts.slice(0, limit)
  })
  if (state !== "open" || scope) return yield* visibleEffect(scope)
  // Each on its own, so many of one scope hide none of the other's.
  const open = yield* Effect.all([
    visibleEffect("instance"),
    visibleEffect("kiln"),
  ])
  return open.flat().sort((left, right) => right.openedAt - left.openedAt)
})

/**
 * Removes the alerts of an instance that is gone, or of everything on a
 * Relay that is, and clears what people were told.
 */
export const deleteAlertsEffect = Effect.fn("alerts.delete")(function* (
  gone:
    | {
        readonly id: string
        readonly kind: ResourceType
        readonly relayId: string
      }
    | { readonly relayId: string }
) {
  const database = yield* Database
  const table = databaseTable("alert")
  const [where, values] =
    "id" in gone
      ? ["relay_id = ? AND resource_id = ?", [gone.relayId, gone.id]]
      : ["relay_id = ?", [gone.relayId]]
  // Together: without its alert, nothing finds a notification to clear.
  const told = yield* database.transaction("alerts.delete", (tx) =>
    Effect.gen(function* () {
      const rows = yield* tx.queryRows<
        RowDataPacket & { id: string; kind: AlertKind }
      >(`SELECT id, kind FROM ${table} WHERE ${where} FOR UPDATE`, values)
      if (!rows.length) return null
      yield* tx.execute(`DELETE FROM ${table} WHERE ${where}`, values)
      yield* queueEndedAlerts(
        tx,
        rows.map(({ id }) => id)
      )
      return yield* Effect.forEach(
        [...new Set(rows.map(({ kind }) => kind))],
        (kind) =>
          resolveNotificationsEffect(
            kind,
            rows.flatMap((row) =>
              row.kind === kind
                ? [sourceKey(row.id), `${sourceKey(row.id)}:resolved`]
                : []
            )
          )
      )
    })
  )
  if (!told) return
  publishAlertChange()
  publishNotificationChange(told.flat())
})

/** Forgets alerts that ended long ago. */
export const pruneAlertsEffect = Effect.fn("alerts.prune")(function* () {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "alerts.prune",
    `DELETE FROM ${databaseTable("alert")} WHERE resolved_at < ?`,
    [now - alertHistoryDays * 86_400_000]
  )
})

// Null for a kind or shape this version of Kiln can't show.
function alertContent(row: AlertRow): AlertContent | null {
  const data =
    typeof row.content === "string" ? JSON.parse(row.content) : row.content
  return Option.getOrNull(
    decodeNotificationContent(row.kind, {
      ...data,
      alertId: row.id,
      openedAt: Number(row.opened_at),
      resolvedAt: row.resolved_at === null ? null : Number(row.resolved_at),
    }).pipe(Option.filter(isAlertContent))
  )
}

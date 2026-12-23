import { randomUUID } from "node:crypto"

import type { AccessPermission } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Option, Predicate, Schema } from "effect"

import type { AuthenticatedUser } from "@/lib/auth-session"
import { isPlatformAdmin } from "@/lib/permissions"
import { loadResourceGrantsEffect } from "@/lib/resource-permissions"
import { Database } from "@/effect/database"
import { alertPermission, alertResource } from "@/lib/alerts"
import { readableSchedulesEffect } from "@/effect/schedule-readers"
import { databaseTable } from "@/lib/database-config"
import { developmentBypassUserId } from "@/lib/development-bypass"
import {
  developmentBypassEnabled,
  emailDeliveryConfig,
} from "@/lib/environment"
import {
  loadNotificationPreferencesEffect,
  loadUserNotificationPreferencesEffect,
} from "@/effect/notification-preferences"
import {
  formerNotificationKinds,
  isAlertContent,
  notificationHistoryLimit,
  scheduleIdsOf,
  storedNotificationContentSchema,
  type InvitationOutcome,
  type KilnNotification,
  type NotificationContent,
  type NotificationKind,
  type NotificationResource,
} from "@/lib/notifications"
import { wakePollingWorker } from "@/lib/polling-worker"
import { publishRealtimeChange } from "@/lib/realtime-source.server"

interface NotificationRow extends RowDataPacket {
  created_at: number | string
  data: unknown
  id: string
  kind: string
  read_at: number | string | null
}

/**
 * How long a push waits for an open tab to show the notification first.
 * A tab the user is using acknowledges it within this, and it isn't pushed.
 */
export const notificationPushDelayMs = 5_000

/**
 * `push_pending` for a push that waits for `push_due_at`. Hearths from before
 * pushes waited claim only 1, so during an upgrade they leave these alone
 * rather than push them at once.
 */
export const pushPendingWhenDue = 2

export interface NotifyOptions {
  /**
   * Whoever did what the notification is about. They know, so they don't
   * hear about it, and a later check never tells them again.
   */
  actorUserId?: string | null
}

/**
 * Delivers one notification to each user, as their notification settings
 * say. A user who already has a notification for `sourceKey` keeps it
 * unchanged, so callers can retry or re-announce without duplicates. The
 * actor, and users who turned the kind off, get it already cleared, so a later
 * announcement of the same event doesn't reach them either. Inside a
 * transaction the rows commit with it. Answers how many users got a new one.
 */
export const notifyUsersEffect = Effect.fn("notifications.notify")(function* (
  userIds: ReadonlyArray<string>,
  sourceKey: string,
  content: NotificationContent,
  options: NotifyOptions = {}
) {
  const recipients = [...new Set(userIds)]
  if (!recipients.length) return 0
  const database = yield* Database
  const preferences = yield* loadNotificationPreferencesEffect(recipients)
  const now = yield* Clock.currentTimeMillis
  const { kind, ...data } = content
  const json = JSON.stringify(data)
  const rows = recipients.map((userId) => {
    const choice = preferences.get(userId)
    const kindChoice = choice?.kinds[kind]
    const hidden = userId === options.actorUserId || kindChoice?.inbox === false
    const push = !hidden && kindChoice?.push !== false
    return {
      clearedAt: hidden ? now : null,
      pushDueAt: push
        ? choice?.skipPushWhileActive === false
          ? now
          : now + notificationPushDelayMs
        : null,
      userId,
    }
  })
  const result = yield* database.execute(
    "notifications.notify",
    `INSERT INTO ${databaseTable("notification")}
       (id, user_id, kind, source_key, data, created_at, read_at,
        dismissed_at, push_pending, push_due_at)
     VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
     ON DUPLICATE KEY UPDATE id = id`,
    rows.flatMap((row) => [
      randomUUID(),
      row.userId,
      kind,
      sourceKey,
      json,
      now,
      row.clearedAt,
      row.clearedAt,
      row.pushDueAt === null ? null : pushPendingWhenDue,
      row.pushDueAt,
    ])
  )
  // MySQL counts an inserted row as 1 and an untouched duplicate as 0.
  return result.affectedRows
})

export interface ReplaceOptions extends NotifyOptions {
  /** Which of the kind's open notifications it replaces. Defaults to all. */
  matches?: (content: NotificationContent) => boolean
  /**
   * Which of those it answers even for someone who won't hear of it, such as
   * a failed deployment their own next one fixed.
   */
  settles?: (content: NotificationContent) => boolean
  /** Names the event, so a retry changes nothing. Defaults to a new event. */
  sourceKey?: string
}

/**
 * Delivers the user a notification that takes the place of their open ones
 * of its kind, or of a kind it replaced, as a running report does: those are
 * cleared, and the new one arrives as news. `content` gets the unread ones,
 * oldest first, to fold in what they said. Someone who won't hear of it keeps
 * what they have, other than what it settles. Inside a transaction it commits
 * with it; then `publishNotificationChange`. Answers whether the inbox changed.
 */
export const replaceNotificationEffect = Effect.fn("notifications.replace")(
  function* (
    userId: string,
    kind: NotificationKind,
    content: (
      unread: ReadonlyArray<NotificationContent>
    ) => NotificationContent,
    options: ReplaceOptions = {}
  ) {
    const database = yield* Database
    const table = databaseTable("notification")
    const now = yield* Clock.currentTimeMillis
    const { actorUserId, matches, settles, sourceKey } = options
    return yield* database.transaction("notifications.replace", (tx) =>
      Effect.gen(function* () {
        // Two at once for one person would each find nothing to replace, and
        // deadlock on the rows they then add. Development sign-in has no user
        // row to hold, but only one person to race.
        yield* tx.queryRows(
          `SELECT id FROM ${databaseTable("user")} WHERE id = ? FOR UPDATE`,
          [userId]
        )
        if (sourceKey !== undefined) {
          const [delivered] = yield* tx.queryRows<RowDataPacket>(
            `SELECT id FROM ${table}
              WHERE user_id = ? AND source_key = ? LIMIT 1`,
            [userId, sourceKey]
          )
          if (delivered) return false
        }
        const kinds = [kind, ...(formerNotificationKinds[kind] ?? [])]
        const rows = yield* tx.queryRows<NotificationRow>(
          `SELECT id, kind, data, created_at, read_at FROM ${table}
            WHERE user_id = ? AND dismissed_at IS NULL
              AND kind IN (${kinds.map(() => "?").join(", ")})
            ORDER BY created_at DESC, id DESC
            FOR UPDATE`,
          [userId, ...kinds]
        )
        const open = rows.flatMap((row) => {
          const decoded = decodeNotificationContent(row.kind, row.data)
          const stored = Option.getOrNull(decoded)
          if (matches && (stored === null || !matches(stored))) return []
          return [{ id: row.id, read: row.read_at !== null, stored }]
        })
        const preferences = yield* loadUserNotificationPreferencesEffect(userId)
        const hidden = userId === actorUserId || !preferences.kinds[kind].inbox
        const replaced = hidden
          ? open.filter(({ stored }) => stored && settles?.(stored))
          : open
        if (replaced.length)
          yield* tx.execute(
            `UPDATE ${table}
                SET dismissed_at = ?, read_at = COALESCE(read_at, ?),
                    push_pending = NULL
              WHERE id IN (${replaced.map(() => "?").join(", ")})`,
            [now, now, ...replaced.map(({ id }) => id)]
          )
        // Oldest first, as they arrived.
        const unread = open
          .filter(({ read }) => !read)
          .reverse()
          .flatMap(({ stored }) => (stored ? [stored] : []))
        const delivered = yield* notifyUsersEffect(
          [userId],
          sourceKey ?? `${kind}:${randomUUID()}`,
          content(unread),
          { actorUserId }
        )
        return delivered > 0 || replaced.length > 0
      })
    )
  }
)

/**
 * Clears the given users' open notifications of a kind that `settles` says are
 * answered, for those an event won't reach, such as a failed deployment on an
 * App someone has since muted. Answers whose inboxes changed.
 */
export const settleNotificationsEffect = Effect.fn("notifications.settle")(
  function* (
    userIds: ReadonlyArray<string>,
    kind: NotificationKind,
    settles: (content: NotificationContent) => boolean
  ) {
    if (!userIds.length) return []
    const database = yield* Database
    const table = databaseTable("notification")
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("notifications.settle", (tx) =>
      Effect.gen(function* () {
        const rows = yield* tx.queryRows<NotificationRow & { user_id: string }>(
          `SELECT id, user_id, kind, data, created_at, read_at FROM ${table}
            WHERE kind = ? AND dismissed_at IS NULL
              AND user_id IN (${userIds.map(() => "?").join(", ")})
            FOR UPDATE`,
          [kind, ...userIds]
        )
        const settled = rows.filter((row) =>
          Option.exists(decodeNotificationContent(row.kind, row.data), settles)
        )
        if (!settled.length) return []
        yield* tx.execute(
          `UPDATE ${table}
              SET dismissed_at = ?, read_at = COALESCE(read_at, ?),
                  push_pending = NULL
            WHERE id IN (${settled.map(() => "?").join(", ")})`,
          [now, now, ...settled.map((row) => row.id)]
        )
        return [...new Set(settled.map((row) => row.user_id))]
      })
    )
  }
)

/**
 * Clears notifications that no longer apply, as an update on offer once it's
 * installed, for everyone who has them. Answers whose inboxes changed, for
 * `publishNotificationChange`; their devices close the cleared ones.
 */
export const resolveNotificationsEffect = Effect.fn("notifications.resolve")(
  function* (kind: NotificationKind, sourceKeys: ReadonlyArray<string>) {
    if (!sourceKeys.length) return []
    const database = yield* Database
    const table = databaseTable("notification")
    const now = yield* Clock.currentTimeMillis
    const keys = sourceKeys.map(() => "?").join(", ")
    return yield* database.transaction("notifications.resolve", (tx) =>
      Effect.gen(function* () {
        const rows = yield* tx.queryRows<RowDataPacket & { user_id: string }>(
          `SELECT DISTINCT user_id FROM ${table}
            WHERE kind = ? AND dismissed_at IS NULL
              AND source_key IN (${keys})
            FOR UPDATE`,
          [kind, ...sourceKeys]
        )
        if (!rows.length) return []
        yield* tx.execute(
          `UPDATE ${table}
              SET dismissed_at = ?, read_at = COALESCE(read_at, ?),
                  push_pending = NULL
            WHERE kind = ? AND dismissed_at IS NULL
              AND source_key IN (${keys})`,
          [now, now, kind, ...sourceKeys]
        )
        return rows.map((row) => row.user_id)
      })
    )
  }
)

/**
 * The source keys of a kind's notifications nobody has cleared yet whose key
 * starts with `prefix`, for finding announcements to resolve.
 */
export const openSourceKeysEffect = Effect.fnUntraced(function* (
  kind: NotificationKind,
  prefix: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { source_key: string }
  >(
    "notifications.openSourceKeys",
    `SELECT DISTINCT source_key FROM ${databaseTable("notification")}
      WHERE kind = ? AND dismissed_at IS NULL AND source_key LIKE ?`,
    [kind, `${prefix.replace(/[\\%_]/g, (match) => `\\${match}`)}%`]
  )
  return rows.map((row) => row.source_key)
})

/**
 * Every source key of a kind's notifications under `prefix`, cleared ones too,
 * for finding what `forgetNotificationsEffect` can forget.
 */
export const sourceKeysEffect = Effect.fnUntraced(function* (
  kind: NotificationKind,
  prefix: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & { source_key: string }
  >(
    "notifications.sourceKeys",
    `SELECT DISTINCT source_key FROM ${databaseTable("notification")}
      WHERE kind = ? AND source_key LIKE ?`,
    [kind, `${prefix.replace(/[\\%_]/g, (match) => `\\${match}`)}%`]
  )
  return rows.map((row) => row.source_key)
})

/**
 * Clears notifications for a condition that has ended and gives up their
 * source keys, so it can notify again if it comes back, even for those who
 * cleared them. The rows stay under keys of their own, since the next push
 * closes what's on a person's devices from them. Answers whose inboxes
 * changed, for `publishNotificationChange`.
 */
export const forgetNotificationsEffect = Effect.fn("notifications.forget")(
  function* (kind: NotificationKind, sourceKeys: ReadonlyArray<string>) {
    if (!sourceKeys.length) return []
    const database = yield* Database
    const table = databaseTable("notification")
    const keys = sourceKeys.map(() => "?").join(", ")
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("notifications.forget", (tx) =>
      Effect.gen(function* () {
        const rows = yield* tx.queryRows<RowDataPacket & { user_id: string }>(
          `SELECT DISTINCT user_id FROM ${table}
            WHERE kind = ? AND dismissed_at IS NULL
              AND source_key IN (${keys})
            FOR UPDATE`,
          [kind, ...sourceKeys]
        )
        yield* tx.execute(
          `UPDATE ${table}
              SET source_key = CONCAT('forgotten:', id),
                  dismissed_at = COALESCE(dismissed_at, ?),
                  read_at = COALESCE(read_at, ?),
                  push_pending = NULL
            WHERE kind = ? AND source_key IN (${keys})`,
          [now, now, kind, ...sourceKeys]
        )
        return rows.map((row) => row.user_id)
      })
    )
  }
)

/**
 * Keeps an open disk limit warning's usage current without making it news.
 * Answers whose inboxes changed.
 */
export const refreshDiskLimitUsageEffect = Effect.fn(
  "notifications.refreshDiskLimitUsage"
)(function* (sourceKey: string, usedBytes: number) {
  const database = yield* Database
  const table = databaseTable("notification")
  const current = String(usedBytes)
  const where = `kind = 'resource.disk-limit' AND dismissed_at IS NULL
    AND source_key = ?
    AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.usedBytes')) <> ?`
  const rows = yield* database.queryRows<RowDataPacket & { user_id: string }>(
    "notifications.diskLimitUsage.find",
    `SELECT user_id FROM ${table} WHERE ${where}`,
    [sourceKey, current]
  )
  if (!rows.length) return []
  yield* database.execute(
    "notifications.diskLimitUsage.refresh",
    `UPDATE ${table}
        SET data = JSON_SET(data, '$.usedBytes', CAST(? AS UNSIGNED))
      WHERE ${where}`,
    [current, sourceKey, current]
  )
  return rows.map((row) => row.user_id)
})

/**
 * Records that a tab the user is using showed these notifications, so they
 * aren't pushed to the user's devices, unless the user wants pushes anyway.
 */
export const acknowledgeNotificationsSeenEffect = Effect.fn(
  "notifications.acknowledgeSeen"
)(function* (userId: string, ids: ReadonlyArray<string>) {
  if (!ids.length) return
  const database = yield* Database
  const preferences = yield* loadUserNotificationPreferencesEffect(userId)
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "notifications.acknowledgeSeen",
    `UPDATE ${databaseTable("notification")}
        SET seen_at = COALESCE(seen_at, ?)${
          preferences.skipPushWhileActive ? ", push_pending = NULL" : ""
        }
      WHERE user_id = ? AND id IN (${ids.map(() => "?").join(", ")})`,
    [now, userId, ...ids]
  )
})

/**
 * Records how a user's invitations ended on their notifications, so the inbox
 * shows the answer in place of Accept and Decline. An answer marks them read;
 * a cancellation leaves them for the user to notice. Inside a transaction the
 * change commits with the decision.
 */
export const resolveInvitationNotificationsEffect = Effect.fn(
  "notifications.resolveInvitations"
)(function* (
  userId: string,
  invitationIds: ReadonlyArray<string>,
  outcome: InvitationOutcome
) {
  if (!invitationIds.length) return
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "notifications.resolveInvitations",
    `UPDATE ${databaseTable("notification")}
        SET data = JSON_SET(data, '$.outcome', ?),
            read_at = COALESCE(read_at, ?)
      WHERE user_id = ? AND kind = 'access.invited'
        AND source_key IN (${invitationIds.map(() => "?").join(", ")})`,
    [
      outcome,
      outcome === "cancelled" ? null : now,
      userId,
      ...invitationIds.map((id) => `access.invited:${id}`),
    ]
  )
})

/**
 * Records on finished moves that the server they left is gone, so their
 * notifications stop offering to delete it. Returns whose notifications
 * changed.
 */
export const resolveMigrationSourceNotificationsEffect = Effect.fn(
  "notifications.resolveMigrationSource"
)(function* (relayId: string, instanceId: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<RowDataPacket & { user_id: string }>(
    "notifications.migrationSource.find",
    `SELECT DISTINCT user_id FROM ${databaseTable("notification")}
      WHERE kind = 'resource.migration'
        AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.source.relayId')) = ?
        AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.source.id')) = ?`,
    [relayId, instanceId]
  )
  if (!rows.length) return []
  yield* database.execute(
    "notifications.migrationSource.resolve",
    `UPDATE ${databaseTable("notification")}
        SET data = JSON_SET(data, '$.sourceDeleted', true)
      WHERE kind = 'resource.migration'
        AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.source.relayId')) = ?
        AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.source.id')) = ?`,
    [relayId, instanceId]
  )
  return rows.map((row) => row.user_id)
})

/**
 * Tells the users' open tabs to reload their notifications, and pushes and
 * emails new ones. Call it once the change is committed.
 */
export function publishNotificationChange(userIds: ReadonlyArray<string>) {
  if (!userIds.length) return
  wakePollingWorker("Notifications.push")
  // Imported here because the emails read the inbox from this module.
  if (emailDeliveryConfig())
    void import("@/lib/notification-emails.server").then((emails) =>
      emails.emailNewNotifications(userIds)
    )
  publishRealtimeChange({
    audience: { kind: "users", userIds: [...new Set(userIds)] },
    topics: ["notifications"],
    type: "hearth.invalidate",
  })
}

type InboxViewer = Pick<
  AuthenticatedUser,
  "id" | "adminView" | "isDevelopmentBypass" | "role"
>

/**
 * What the user can read by their own grants, whatever their role: on whole
 * Relays, and single resources elsewhere. `holds` decides for one.
 */
export const readableResourcesEffect = Effect.fnUntraced(function* (
  userId: string
) {
  const grants = yield* loadResourceGrantsEffect(userId)
  return {
    holds: (
      { type, relayId, id }: NotificationResource,
      permission: AccessPermission
    ) =>
      grants.some(
        (grant) =>
          grant.relayId === relayId &&
          (grant.resourceType === "relay" ||
            (grant.resourceType === type && grant.resourceId === id)) &&
          grant.permissions.includes(permission)
      ),
    relayIds: grants.flatMap((grant) =>
      grant.resourceType === "relay" ? [grant.relayId] : []
    ),
    resourceIds: grants.flatMap((grant) =>
      grant.resourceType === "relay" ? [] : [grant.resourceId]
    ),
  }
})

// An alert shows only to those who may still see it, as on the Alerts page.
// The rest was news to whoever got it, but in an administrator's personal view
// it may have arrived solely because they run Kiln, other than invitations,
// removals and transfers, which are addressed to the person.
const inboxOf = Effect.fnUntraced(function* (
  user: InboxViewer,
  rows: KilnNotification[]
) {
  const personal = user.adminView === "personal"
  if (
    isPlatformAdmin(user) ||
    !rows.some(({ content }) => personal || isAlertContent(content))
  )
    return rows
  const { holds } = yield* readableResourcesEffect(user.id)
  const schedules = yield* readableSchedulesEffect(
    user,
    scheduleIdsOf(rows.map(({ content }) => content))
  )
  const readable = (resource: NotificationResource) =>
    holds(resource, `${resource.type}.read`)
  return rows.filter(({ content }) => {
    if (isAlertContent(content)) {
      if (content.kind === "schedule.failed")
        return schedules.has(content.scheduleId)
      const resource = alertResource(content)
      return (
        resource !== null &&
        holds(resource, alertPermission(content.kind, resource.type))
      )
    }
    if (!personal) return true
    switch (content.kind) {
      case "access.invited":
      case "access.removed":
      case "resource.migration":
        return true
      case "kiln.release":
      case "kiln.backup-overdue":
        return false
      // Summaries include totals for the whole group. Don't show a mixed
      // report with numbers that don't match the visible resources.
      case "security.report":
        return content.resources.every(readable)
      case "kiln.updated":
        return (
          !content.hearth &&
          Boolean(content.relays?.length && content.relays.every(readable))
        )
      default:
        return readable(content.resource)
    }
  })
})

/**
 * The user's newest notifications, newest first. History is capped so the
 * whole inbox stays one small sync. Unanswered invitations carry their
 * invitation's current state, so one answered elsewhere, cancelled, or
 * expired never offers Accept and Decline.
 */
export const listNotificationsEffect = Effect.fn("notifications.list")(
  function* (user: InboxViewer) {
    const userId = user.id
    const database = yield* Database
    const rows = yield* database.queryRows<NotificationRow>(
      "notifications.list",
      `SELECT id, kind, data, created_at, read_at
         FROM ${databaseTable("notification")}
        WHERE user_id = ? AND dismissed_at IS NULL
        ORDER BY created_at DESC, id DESC
        LIMIT ${notificationHistoryLimit}`,
      [userId]
    )
    const decoded = rows.flatMap((row): Array<KilnNotification> => {
      // Rows outlive Kiln versions; skip kinds this version can't show.
      const content = decodeNotificationContent(row.kind, row.data)
      return Option.isSome(content)
        ? [
            {
              content: content.value,
              createdAt: Number(row.created_at),
              id: row.id,
              readAt: row.read_at === null ? null : Number(row.read_at),
            },
          ]
        : []
    })
    const notifications = yield* inboxOf(user, decoded)
    const outcomes = yield* invitationOutcomesEffect(
      userId,
      notifications.flatMap(({ content }) =>
        content.kind === "access.invited" && content.outcome === undefined
          ? [content.invitationId]
          : []
      )
    )
    return notifications.map((notification) => {
      const { content } = notification
      if (content.kind !== "access.invited" || content.outcome !== undefined)
        return notification
      const outcome = outcomes.get(content.invitationId)
      return outcome
        ? { ...notification, content: { ...content, outcome } }
        : notification
    })
  }
)

// The state of the user's invitations that are no longer pending. One that
// no longer exists counts as cancelled.
const invitationOutcomesEffect = Effect.fnUntraced(function* (
  userId: string,
  invitationIds: ReadonlyArray<string>
) {
  const outcomes = new Map<string, InvitationOutcome>()
  if (!invitationIds.length) return outcomes
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const rows = yield* database.queryRows<
    RowDataPacket & { id: string; outcome: InvitationOutcome | null }
  >(
    "notifications.invitationOutcomes",
    `SELECT id,
            CASE
              WHEN accepted_at IS NOT NULL THEN 'accepted'
              WHEN declined_at IS NOT NULL THEN 'declined'
              WHEN revoked_at IS NOT NULL OR cancelled_at IS NOT NULL
                THEN 'cancelled'
              WHEN expires_at <= ? THEN 'expired'
            END AS outcome
       FROM ${databaseTable("invitation")}
      WHERE user_id = ? AND id IN (${invitationIds.map(() => "?").join(", ")})`,
    [now, userId, ...invitationIds]
  )
  for (const id of invitationIds) outcomes.set(id, "cancelled")
  for (const row of rows) {
    if (row.outcome) outcomes.set(row.id, row.outcome)
    else outcomes.delete(row.id)
  }
  return outcomes
})

/**
 * Marks the user's unread notifications as read: the given IDs, or all of
 * them. Returns the IDs this call marked.
 */
export const markNotificationsReadEffect = Effect.fn("notifications.markRead")(
  function* (user: InboxViewer, requested: ReadonlyArray<string> | "all") {
    const userId = user.id
    const ids =
      user.adminView === "personal"
        ? (yield* listNotificationsEffect(user)).flatMap(({ id }) =>
            requested === "all" || requested.includes(id) ? [id] : []
          )
        : requested
    if (ids !== "all" && !ids.length) return []
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("notifications.markRead", (tx) =>
      Effect.gen(function* () {
        const unread = yield* tx.queryRows<RowDataPacket & { id: string }>(
          `SELECT id FROM ${databaseTable("notification")}
            WHERE user_id = ? AND read_at IS NULL AND dismissed_at IS NULL${
              ids === "all"
                ? ""
                : ` AND id IN (${ids.map(() => "?").join(", ")})`
            }
            FOR UPDATE`,
          ids === "all" ? [userId] : [userId, ...ids]
        )
        const marked = unread.map((row) => row.id)
        if (!marked.length) return marked
        yield* tx.execute(
          `UPDATE ${databaseTable("notification")}
              SET read_at = ?
            WHERE user_id = ? AND id IN (${marked.map(() => "?").join(", ")})`,
          [now, userId, ...marked]
        )
        return marked
      })
    )
  }
)

/**
 * Clears one of the user's notifications. The row stays dismissed so the event
 * that sent it is never delivered to this user again.
 */
export const dismissNotificationEffect = Effect.fn("notifications.dismiss")(
  function* (userId: string, id: string) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const result = yield* database.execute(
      "notifications.dismiss",
      `UPDATE ${databaseTable("notification")}
          SET dismissed_at = ?, read_at = COALESCE(read_at, ?)
        WHERE id = ? AND user_id = ? AND dismissed_at IS NULL`,
      [now, now, id, userId]
    )
    return result.affectedRows
  }
)

/**
 * Clears the user's notifications created at or before `through`, so anything
 * delivered after the user looked stays in the inbox.
 */
export const clearNotificationsEffect = Effect.fn("notifications.clear")(
  function* (user: InboxViewer, through: number) {
    const userId = user.id
    const ids =
      user.adminView === "personal"
        ? (yield* listNotificationsEffect(user)).map(({ id }) => id)
        : null
    if (ids?.length === 0) return 0
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const result = yield* database.execute(
      "notifications.clear",
      `UPDATE ${databaseTable("notification")}
          SET dismissed_at = ?, read_at = COALESCE(read_at, ?)
        WHERE user_id = ? AND dismissed_at IS NULL AND created_at <= ?${ids ? ` AND id IN (${ids.map(() => "?").join(", ")})` : ""}`,
      [now, now, userId, through, ...(ids ?? [])]
    )
    return result.affectedRows
  }
)

/** Enabled platform administrators, who hear about Kiln releases. */
export const platformAdminIdsEffect = Effect.fn("notifications.platformAdmins")(
  function* () {
    const database = yield* Database
    const rows = yield* database.queryRows<RowDataPacket & { id: string }>(
      "notifications.platformAdmins",
      `SELECT id FROM ${databaseTable("user")}
        WHERE role = 'admin' AND status = 'enabled'`
    )
    const ids = rows.map((row) => row.id)
    return developmentBypassEnabled() ? [...ids, developmentBypassUserId] : ids
  }
)

const decodeJsonString = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
)

/**
 * A stored notification's content, or none for a kind or shape this version
 * of Kiln can't show.
 */
export function decodeNotificationContent(
  kind: string,
  data: unknown
): Option.Option<NotificationContent> {
  const value =
    typeof data === "string" ? decodeJsonString(data) : Option.some(data)
  return value.pipe(
    Option.filter(Predicate.isObject),
    Option.flatMap((value) => {
      const parsed = storedNotificationContentSchema.safeParse({
        ...value,
        kind,
      })
      return parsed.success ? Option.some(parsed.data) : Option.none()
    })
  )
}

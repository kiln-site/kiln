import { createHash } from "node:crypto"

import type { KilnSealedPush } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import * as webpush from "web-push"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"

import appIcon192 from "@/assets/branding/app-icon-192.png?no-inline"
import { Database } from "@/effect/database"
import { CredentialError, ExternalServiceError } from "@/effect/errors"
import {
  decodeNotificationContent,
  pushPendingWhenDue,
} from "@/effect/notifications"
import { databaseTable } from "@/lib/database-config"
import { developmentBypassUserId } from "@/lib/development-bypass"
import {
  betterAuthSecrets,
  developmentBypassEnabled,
  kilnPublicUrl,
} from "@/lib/environment"
import { accountPolicyFromRow, isEligibleAccount } from "@/lib/account-policy"
import {
  isUpdate,
  notificationGroupKey,
  updateSummary,
  updateReviewHref,
  updateKinds,
  type UpdateKind,
} from "@/lib/notification-groups"
import { kilnOutageTag, type NotificationContent } from "@/lib/notifications"
import { notificationDetail, notificationTitle } from "@/lib/notification-text"
import { isPushServiceEndpoint } from "@/lib/push-endpoint"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"

/** A browser's push subscription, as `PushSubscription.toJSON()` gives it. */
export interface PushSubscriptionInput {
  endpoint: string
  keys: { auth: string; p256dh: string }
}

/** What the service worker shows. `tag` replaces an earlier one with it. */
export interface PushMessage {
  badge: string
  body?: string
  /**
   * Tags of notifications this device may still show that were read or
   * cleared since, which the service worker closes.
   */
  close?: Array<string>
  icon: string
  tag: string
  renotify?: boolean
  /** It's news when what it replaces on the device had another state. */
  state?: string
  title: string
  url: string
}

export interface VapidKeys {
  privateKey: string
  publicKey: string
}

/**
 * Sends one push message. "gone" means the push service no longer knows the
 * subscription, as after the user turned notifications off in the browser.
 */
export class WebPush extends Context.Service<
  WebPush,
  {
    readonly send: (
      subscription: PushSubscriptionInput,
      message: PushMessage,
      vapid: VapidKeys
    ) => Effect.Effect<"delivered" | "gone", ExternalServiceError>
  }
>()("kiln/WebPush") {
  static readonly layer = Layer.succeed(
    WebPush,
    WebPush.of({
      send: (subscription, message, vapid) =>
        Effect.gen(function* () {
          if (!isPushServiceEndpoint(subscription.endpoint))
            return yield* ExternalServiceError.make({
              message: "Invalid push service endpoint",
              service: "web-push",
            })
          return yield* Effect.tryPromise({
            try: () =>
              webpush.sendNotification(subscription, JSON.stringify(message), {
                TTL: 24 * 60 * 60,
                timeout: 10_000,
                vapidDetails: { subject: vapidSubject(), ...vapid },
              }),
            catch: (cause) => cause,
          }).pipe(
            Effect.as("delivered" as const),
            Effect.catch((cause) =>
              cause instanceof webpush.WebPushError &&
              (cause.statusCode === 404 || cause.statusCode === 410)
                ? Effect.succeed("gone" as const)
                : Effect.fail(
                    ExternalServiceError.make({
                      cause,
                      message:
                        cause instanceof webpush.WebPushError
                          ? `Push service answered ${cause.statusCode}`
                          : "Push service could not be reached",
                      service: "web-push",
                    })
                  )
            )
          )
        }),
    })
  )
}

/** How long push services take a message sealed now, at the least. */
export const sealedPushLifetimeMs = (12 * 60 - 5) * 60_000

/**
 * Encrypts and signs a message for one device without sending it, for a Relay
 * to send as it is should Hearth be down. It holds none of Hearth's keys.
 */
export function sealPush(
  { endpoint, keys }: PushSubscriptionInput,
  message: Omit<PushMessage, "badge" | "icon">,
  vapid: VapidKeys
): KilnSealedPush {
  const { body, headers } = webpush.generateRequestDetails(
    { endpoint, keys },
    JSON.stringify(pushMessage(message)),
    {
      TTL: 12 * 60 * 60,
      // One that still waits for the device is replaced like one it shows.
      topic: message.tag,
      urgency: "high",
      // Good for 12 hours unless it's told otherwise.
      vapidDetails: { subject: vapidSubject(), ...vapid },
    }
  )
  return {
    body: Buffer.from(body ?? "").toString("base64"),
    headers: Object.fromEntries(
      Object.entries(headers).flatMap(([name, value]) =>
        // Whoever sends it counts it.
        name.toLowerCase() === "content-length" ? [] : [[name, String(value)]]
      )
    ),
  }
}

// Push services want a way to reach whoever sends; Apple refuses localhost.
function vapidSubject() {
  const url = kilnPublicUrl()
  return url.protocol === "https:" && url.hostname !== "localhost"
    ? url.origin
    : "mailto:push@kiln.site"
}

const vapidSettingId = "6f1c8e0a-3b9d-4c52-9a77-2e5d1f0b8c41"
const vapidSettingKey = "push.vapid"
const VAPID_PRIVATE_KEY_PURPOSE = "kiln-web-push-vapid-private-key"

const StoredVapidKeys = Schema.Struct({
  privateKeyCiphertext: Schema.String,
  publicKey: Schema.String,
})
const decodeStoredVapidKeys = Schema.decodeUnknownOption(StoredVapidKeys)
const decodeStoredVapidKeysJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(StoredVapidKeys)
)

// The last decryption, by ciphertext and the newest secret's version, so a
// key another Hearth re-encrypted, or a new secret that calls for
// re-encrypting, is read again rather than served from memory.
let decryptedVapidKeys:
  | { ciphertext: string; keys: VapidKeys; secretVersion: number }
  | undefined

/**
 * This installation's VAPID keys, made on first use. Every subscription is
 * bound to the public key, so they are kept for good; the private key is
 * stored encrypted with Hearth's secrets, and re-encrypted with the newest
 * secret once it was encrypted with an older one, so retiring that secret
 * keeps push working.
 */
export const vapidKeysEffect = Effect.fnUntraced(function* () {
  const database = yield* Database
  const load = database
    .queryRows<RowDataPacket & { setting_value: unknown }>(
      "notifications.push.loadVapidKeys",
      `SELECT setting_value FROM ${databaseTable("setting")}
        WHERE id = ? AND user_id IS NULL AND setting_key = ?
        LIMIT 1`,
      [vapidSettingId, vapidSettingKey]
    )
    .pipe(
      Effect.map(([row]) =>
        row === undefined
          ? Option.none()
          : typeof row.setting_value === "string"
            ? decodeStoredVapidKeysJson(row.setting_value)
            : decodeStoredVapidKeys(row.setting_value)
      )
    )
  let stored = yield* load
  if (Option.isNone(stored)) {
    const created = webpush.generateVAPIDKeys()
    const privateKeyCiphertext = yield* Effect.try({
      try: () =>
        encryptWithKeyring(
          created.privateKey,
          betterAuthSecrets(),
          VAPID_PRIVATE_KEY_PURPOSE
        ),
      catch: (cause) =>
        CredentialError.make({ cause, operation: "encrypt_vapid_key" }),
    })
    const now = yield* Clock.currentTimeMillis
    // Another Hearth may have made keys meanwhile; the first ones stay.
    yield* database.execute(
      "notifications.push.saveVapidKeys",
      `INSERT INTO ${databaseTable("setting")}
         (id, user_id, setting_key, setting_value, created_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE id = id`,
      [
        vapidSettingId,
        vapidSettingKey,
        JSON.stringify({ privateKeyCiphertext, publicKey: created.publicKey }),
        new Date(now),
        new Date(now),
      ]
    )
    stored = yield* load
  }
  if (Option.isNone(stored)) {
    return yield* CredentialError.make({
      cause: new Error("Stored VAPID keys are malformed"),
      operation: "load_vapid_key",
    })
  }
  const { privateKeyCiphertext, publicKey } = stored.value
  const secrets = betterAuthSecrets()
  const secretVersion = secrets[0]?.version ?? -1
  if (
    decryptedVapidKeys?.ciphertext === privateKeyCiphertext &&
    decryptedVapidKeys.secretVersion === secretVersion
  )
    return decryptedVapidKeys.keys
  const decrypted = yield* Effect.try({
    try: () =>
      decryptWithKeyring(
        privateKeyCiphertext,
        secrets,
        VAPID_PRIVATE_KEY_PURPOSE
      ),
    catch: (cause) =>
      CredentialError.make({ cause, operation: "decrypt_vapid_key" }),
  })
  const keys = { privateKey: decrypted.plaintext, publicKey }
  if (decrypted.needsRotation) {
    const rotated = yield* Effect.try({
      try: () =>
        encryptWithKeyring(
          decrypted.plaintext,
          secrets,
          VAPID_PRIVATE_KEY_PURPOSE
        ),
      catch: (cause) =>
        CredentialError.make({ cause, operation: "encrypt_vapid_key" }),
    })
    const now = yield* Clock.currentTimeMillis
    // Only if no other Hearth replaced it meanwhile.
    yield* database.execute(
      "notifications.push.rotateVapidKey",
      `UPDATE ${databaseTable("setting")}
          SET setting_value = ?, updated_at = ?
        WHERE id = ? AND user_id IS NULL AND setting_key = ?
          AND JSON_UNQUOTE(JSON_EXTRACT(setting_value, '$.privateKeyCiphertext')) = ?`,
      [
        JSON.stringify({ privateKeyCiphertext: rotated, publicKey }),
        new Date(now),
        vapidSettingId,
        vapidSettingKey,
        privateKeyCiphertext,
      ]
    )
    return keys
  }
  decryptedVapidKeys = { ciphertext: privateKeyCiphertext, keys, secretVersion }
  return keys
})

// One row per user and endpoint, so subscribing again from the same browser
// replaces the row.
function subscriptionId(userId: string, endpoint: string) {
  return createHash("sha256").update(`${userId}\n${endpoint}`).digest("hex")
}

// Enough for every browser a person uses; more only multiplies what each
// notification sends.
const maxSubscriptionsPerUser = 20

/**
 * Saves a device's subscription for the signed-in user, tied to the session
 * that turned push on.
 */
export const savePushSubscriptionEffect = Effect.fn(
  "notifications.push.subscribe"
)(function* (
  userId: string,
  sessionId: string,
  subscription: PushSubscriptionInput
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const table = databaseTable("push_subscription")
  yield* database.execute(
    "notifications.push.subscribe",
    `INSERT INTO ${table}
       (id, user_id, session_id, endpoint, p256dh, auth, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE session_id = VALUES(session_id),
                             p256dh = VALUES(p256dh),
                             auth = VALUES(auth),
                             updated_at = VALUES(updated_at)`,
    [
      subscriptionId(userId, subscription.endpoint),
      userId,
      sessionId,
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth,
      now,
      now,
    ]
  )
  yield* database.execute(
    "notifications.push.trimSubscriptions",
    `DELETE FROM ${table}
      WHERE user_id = ? AND id NOT IN (
        SELECT id FROM (
          SELECT id FROM ${table}
           WHERE user_id = ?
           ORDER BY updated_at DESC
           LIMIT ${maxSubscriptionsPerUser}
        ) AS newest
      )`,
    [userId, userId]
  )
})

export const removePushSubscriptionEffect = Effect.fn(
  "notifications.push.unsubscribe"
)(function* (userId: string, endpoint: string) {
  const database = yield* Database
  yield* database.execute(
    "notifications.push.unsubscribe",
    `DELETE FROM ${databaseTable("push_subscription")} WHERE id = ?`,
    [subscriptionId(userId, endpoint)]
  )
})

/** Whether this browser's endpoint gets the session's user's pushes. */
export const pushSubscribedEffect = Effect.fn("notifications.push.state")(
  function* (userId: string, sessionId: string, endpoint: string) {
    const database = yield* Database
    const rows = yield* database.queryRows<RowDataPacket>(
      "notifications.push.state",
      `SELECT 1 FROM ${databaseTable("push_subscription")}
        WHERE id = ? AND session_id = ?
        LIMIT 1`,
      [subscriptionId(userId, endpoint), sessionId]
    )
    return rows.length > 0
  }
)

interface SubscriptionRow extends RowDataPacket {
  auth: string
  emailVerifiedAt: Date | string | null
  endpoint: string
  id: string
  legacyVerificationRecordedAt: Date | string | null
  manuallyVerifiedAt: Date | string | null
  p256dh: string
  session_active: number | string
  session_id: string
  status: string | null
  statusExpiresAt: Date | string | null
  user_id: string
}

// The users' subscriptions that may get pushes now: the sign-in that made
// them is still active and the account may still read its inbox. The
// development sign-in has no session or user row. `stale` ones, whose
// sign-in ended or whose endpoint isn't a push service, can go; ones whose
// account is disabled or unverified are kept for when it can sign in again.
const deliverableSubscriptionsEffect = Effect.fnUntraced(function* (
  userIds: ReadonlyArray<string>
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const developmentSession = developmentBypassEnabled()
    ? `development:${developmentBypassUserId}`
    : null
  const rows = yield* database.queryRows<SubscriptionRow>(
    "notifications.push.subscriptions",
    `SELECT push.id, push.user_id, push.session_id, push.endpoint,
            push.p256dh, push.auth,
            (auth_session.id IS NOT NULL) AS session_active,
            auth_user.status, auth_user.statusExpiresAt,
            auth_user.emailVerifiedAt, auth_user.manuallyVerifiedAt,
            auth_user.legacyVerificationRecordedAt
       FROM ${databaseTable("push_subscription")} AS push
       LEFT JOIN ${databaseTable("session")} AS auth_session
         ON auth_session.id = push.session_id
        AND auth_session.userId = push.user_id
        AND auth_session.expiresAt > ?
       LEFT JOIN ${databaseTable("user")} AS auth_user
         ON auth_user.id = push.user_id
      WHERE push.user_id IN (${userIds.map(() => "?").join(", ")})`,
    [new Date(now), ...userIds]
  )
  const development = (row: SubscriptionRow) =>
    developmentSession !== null && row.session_id === developmentSession
  // Endpoints were checked when saved; checking again keeps a row written
  // any other way from aiming Hearth at another host.
  const stale = (row: SubscriptionRow) =>
    !isPushServiceEndpoint(row.endpoint) ||
    (!development(row) && Number(row.session_active) !== 1)
  const eligible = (row: SubscriptionRow) =>
    development(row) ||
    (row.status !== null && isEligibleAccount(accountPolicyFromRow(row)))
  return {
    deliverable: rows.filter((row) => !stale(row) && eligible(row)),
    stale: rows.filter(stale),
  }
})

/** The users' devices that may get pushes now, each once. */
export const pushDevicesEffect = Effect.fnUntraced(function* (
  userIds: ReadonlyArray<string>
) {
  if (!userIds.length) return []
  const { deliverable } = yield* deliverableSubscriptionsEffect(userIds)
  const devices = new Map(
    deliverable.map(({ auth, endpoint, p256dh }) => [
      endpoint,
      { endpoint, keys: { auth, p256dh } } satisfies PushSubscriptionInput,
    ])
  )
  return [...devices.values()].sort((one, other) =>
    one.endpoint < other.endpoint ? -1 : 1
  )
})

interface PendingNotificationRow extends RowDataPacket {
  push_due_at: number | string | null
  created_at: number | string
  data: unknown
  dismissed_at: number | string | null
  id: string
  kind: string
  read_at: number | string | null
  user_id: string
}

// A notification older than this when Hearth gets to it, as after Hearth was
// down, stays in the inbox without buzzing anyone's phone.
const pushWindowMs = 60 * 60_000
const pushBatchSize = 200
// Let the last few checks come due too, without cutting short an active
// tab's chance to acknowledge each offer. Other kinds keep their deadline.
const updateWindowMs = 1500
const updatePlaceholders = updateKinds.map(() => "?").join(", ")

function announcementKey(
  user: string,
  id: string,
  content: NotificationContent
) {
  return JSON.stringify([user, notificationGroupKey({ id, content })])
}

// Reuse one tag per account and kind, including across claim batches. Never
// put an account identifier or a list of hundreds of IDs on the lock screen.
function updateTag(userId: string, kind: UpdateKind) {
  return (
    kind + ":" + createHash("sha256").update(userId).digest("hex").slice(0, 24)
  )
}

/**
 * When the next notification waiting to be pushed is due, or null when none
 * waits. Ones from before pushes waited are due at once.
 */
export const nextPushDueEffect = Effect.fnUntraced(function* () {
  const database = yield* Database
  const [row] = yield* database.queryRows<
    RowDataPacket & { due: number | string | null }
  >(
    "notifications.push.pending",
    `SELECT MIN(COALESCE(push_due_at, 0) +
          CASE WHEN kind IN (${updatePlaceholders}) THEN ? ELSE 0 END) AS due
       FROM ${databaseTable("notification")}
      WHERE push_pending IN (1, ?)`,
    [...updateKinds, updateWindowMs, pushPendingWhenDue]
  )
  return row?.due === null || row?.due === undefined ? null : Number(row.due)
})

// How far back, and how many, read or cleared notifications a push asks the
// device to close, so a phone that was offline catches up with its next one.
const closeWindowMs = 24 * 60 * 60_000
const closeLimit = 20

// Each user's notifications pushed recently and read or cleared since.
const closedSincePushedEffect = Effect.fnUntraced(function* (
  userIds: ReadonlyArray<string>,
  now: number
) {
  const closed = new Map<string, Array<string>>()
  if (!userIds.length) return closed
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & {
      id: string
      user_id: string
      kind: string
      settled: number | string
    }
  >(
    "notifications.push.closed",
    `SELECT id, user_id, kind, (read_at IS NOT NULL OR dismissed_at IS NOT NULL) AS settled FROM ${databaseTable("notification")}
      WHERE user_id IN (${userIds.map(() => "?").join(", ")})
        AND created_at >= ? AND pushed_at IS NOT NULL
        AND (read_at IS NOT NULL OR dismissed_at IS NOT NULL OR kind IN (${updatePlaceholders}))
      ORDER BY created_at DESC`,
    [...userIds, now - closeWindowMs, ...updateKinds]
  )
  // A device may still have an individual push or a summary. Keep the
  // summary until the last pushed offer of its kind settles.
  const settled = new Map<string, string>()
  const open = new Set<string>()
  for (const row of rows) {
    const kind = updateKinds.find((kind) => kind === row.kind)
    if (kind) {
      const tag = updateTag(row.user_id, kind)
      if (!Number(row.settled)) {
        open.add(tag)
        continue
      }
      settled.set(tag, row.user_id)
    }
    const ids = closed.get(row.user_id) ?? []
    if (ids.length < closeLimit) ids.push(row.id)
    closed.set(row.user_id, ids)
  }
  for (const [tag, user] of settled) {
    if (!open.has(tag)) closed.get(user)?.push(tag)
  }
  return closed
})

/**
 * Pushes notifications waiting to be pushed to their users' devices, each
 * once even with several Hearths, once they're due. Ones already read,
 * cleared, or too old are let go without sending; ones a tab the user was
 * using showed were let go when it said so. Subscriptions the push service no longer knows, or
 * whose sign-in ended, are deleted.
 *
 * Delivery is best effort: a notification is claimed before sending, so one
 * a push service drops, or a Hearth that stops mid-pass, isn't retried. The
 * inbox still has it.
 */
export const pushPendingNotificationsEffect = Effect.fn("notifications.push")(
  function* () {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const table = databaseTable("notification")
    // Keys that can't be read, as with the wrong secrets, fail the pass
    // before anything is claimed, so those notifications wait for a fix.
    const anySubscriptions = yield* database.queryRows<RowDataPacket>(
      "notifications.push.anySubscription",
      `SELECT 1 FROM ${databaseTable("push_subscription")} LIMIT 1`
    )
    const vapid = anySubscriptions.length ? yield* vapidKeysEffect() : null
    const { claimed, previous } = yield* database.transaction(
      "notifications.push.claim",
      (tx) =>
        Effect.gen(function* () {
          const due = yield* tx.queryRows<PendingNotificationRow>(
            `SELECT id, user_id, kind, data, created_at, read_at, dismissed_at, push_due_at
               FROM ${table}
              WHERE push_pending IN (1, ?)
                AND (push_due_at IS NULL OR push_due_at <= ?)
              ORDER BY push_due_at, created_at
              LIMIT ${pushBatchSize}
              FOR UPDATE SKIP LOCKED`,
            [pushPendingWhenDue, now]
          )
          // An unrelated push can wake the worker mid-burst. In deadline
          // order, only release peers once their first offer has waited.
          const ready = new Set<string>()
          const rows = due.filter((row) => {
            const kind = updateKinds.find((kind) => kind === row.kind)
            if (!kind) return true
            const key = kind + ":" + row.user_id
            if (Number(row.push_due_at) + updateWindowMs <= now) ready.add(key)
            return ready.has(key)
          })
          // A release can be discovered over several sweeps. Check for
          // earlier unread members before stamping this batch as pushed.
          // A tab acknowledgement also counts as an announcement.
          const recipients = [
            ...new Set(
              rows
                .filter((row) => updateKinds.some((kind) => kind === row.kind))
                .map((row) => row.user_id)
            ),
          ]
          const previous = recipients.length
            ? yield* tx.queryRows<
                RowDataPacket & {
                  id: string
                  user_id: string
                  kind: string
                  data: unknown
                  announced_at: number | string
                }
              >(
                `SELECT id, user_id, kind, data, IF(pushed_at IS NULL, seen_at, 0) AS announced_at
                 FROM ${table}
                WHERE user_id IN (${recipients.map(() => "?").join(", ")})
                  AND kind IN (${updatePlaceholders})
                  AND dismissed_at IS NULL AND read_at IS NULL AND push_pending IS NULL
                  AND (pushed_at IS NOT NULL OR seen_at IS NOT NULL)`,
                [...recipients, ...updateKinds]
              )
            : []
          if (rows.length)
            yield* tx.execute(
              `UPDATE ${table} SET push_pending = NULL, pushed_at = ?
                WHERE id IN (${rows.map(() => "?").join(", ")})`,
              [now, ...rows.map((row) => row.id)]
            )
          return { claimed: rows, previous }
        })
    )
    // A previous push covers even a large sweep split across claims. A
    // tab can only acknowledge offers that existed when it saw the toast.
    // Leave any unacknowledged peers from that same check eligible.
    const announced = new Map<string, number>()
    for (const row of previous) {
      const decoded = decodeNotificationContent(row.kind, row.data)
      if (Option.isNone(decoded)) continue
      const key = announcementKey(row.user_id, row.id, decoded.value)
      announced.set(
        key,
        Math.min(announced.get(key) ?? Infinity, Number(row.announced_at))
      )
    }
    const groups = new Map<
      string,
      {
        userId: string
        rows: Array<{ id: string; content: NotificationContent }>
      }
    >()
    for (const row of claimed) {
      if (
        row.read_at !== null ||
        row.dismissed_at !== null ||
        Number(row.created_at) < now - pushWindowMs
      )
        continue
      const decoded = decodeNotificationContent(row.kind, row.data)
      if (Option.isNone(decoded)) continue
      const content = decoded.value
      if (
        isUpdate(content) &&
        (announced.get(announcementKey(row.user_id, row.id, content)) ??
          Infinity) < Number(row.created_at)
      )
        continue
      const key = isUpdate(content)
        ? updateTag(row.user_id, content.kind)
        : row.id
      const group = groups.get(key)
      const entry = { id: row.id, content }
      if (group) group.rows.push(entry)
      else groups.set(key, { userId: row.user_id, rows: [entry] })
    }
    const pending = Array.from(groups, ([tag, { userId, rows }]) => {
      const first = rows[0]!
      const { content, id } = first
      if (rows.length > 1 && isUpdate(content)) {
        const { title, detail } = updateSummary(rows)
        return {
          userId,
          message: pushMessage({
            body: detail,
            // Repeats were filtered out before grouping. A fresh release
            // should still alert when it replaces a summary on the device.
            renotify: true,
            tag,
            title,
            url: updateReviewHref(content.kind),
          }),
        }
      }
      return {
        userId,
        message: pushMessage({
          body: notificationDetail(content) ?? undefined,
          ...(content.kind === "kiln.unreachable"
            ? // A Relay may have said so already.
              {
                state: content.resolvedAt === null ? "down" : "over",
                tag: kilnOutageTag,
              }
            : { tag: id }),
          title: notificationTitle(content),
          url: `/notifications/${id}`,
        }),
      }
    })
    if (!pending.length || !vapid) return claimed.length

    const userIds = [...new Set(pending.map((entry) => entry.userId))]
    const [{ deliverable, stale }, closed] = yield* Effect.all([
      deliverableSubscriptionsEffect(userIds),
      closedSincePushedEffect(userIds, now),
    ])
    const gone = stale.map((row) => row.id)
    if (deliverable.length) {
      const webPush = yield* WebPush
      const deliveries = pending.flatMap(({ message, userId }) => {
        const close = closed.get(userId)
        const sent = close?.length ? { ...message, close } : message
        return deliverable
          .filter((subscription) => subscription.user_id === userId)
          .map((subscription) => ({ message: sent, subscription }))
      })
      yield* Effect.forEach(
        deliveries,
        ({ message, subscription }) =>
          webPush
            .send(
              {
                endpoint: subscription.endpoint,
                keys: { auth: subscription.auth, p256dh: subscription.p256dh },
              },
              message,
              vapid
            )
            .pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  if (result === "gone") gone.push(subscription.id)
                })
              ),
              // One unreachable device doesn't hold back the others; the
              // notification is still in the inbox.
              Effect.catch((error) =>
                Effect.logWarning("Push notification not delivered", error)
              )
            ),
        { concurrency: 8, discard: true }
      )
    }
    if (gone.length)
      yield* database.execute(
        "notifications.push.removeGone",
        `DELETE FROM ${databaseTable("push_subscription")}
          WHERE id IN (${gone.map(() => "?").join(", ")})`,
        gone
      )
    return claimed.length
  }
)

// The badge is Android's status bar icon. It lives in `public`, since only
// the server names it and the browser fetches it.
function pushMessage(
  message: Omit<PushMessage, "badge" | "icon">
): PushMessage {
  return { ...message, badge: "/notification-badge.png", icon: appIcon192 }
}

/**
 * Sends the device a confirmation, so turning push on shows right away
 * whether it works. A subscription the push service refuses is removed.
 */
export const sendPushConfirmationEffect = Effect.fn(
  "notifications.push.confirm"
)(function* (userId: string, subscription: PushSubscriptionInput) {
  if (!isPushServiceEndpoint(subscription.endpoint)) return
  const vapid = yield* vapidKeysEffect()
  const webPush = yield* WebPush
  const result = yield* webPush
    .send(
      subscription,
      pushMessage({
        body: "Kiln will notify this device about invitations, updates, and warnings.",
        tag: "push-enabled",
        title: "Push notifications are on",
        url: "/notifications",
      }),
      vapid
    )
    .pipe(
      Effect.tapError(() =>
        removePushSubscriptionEffect(userId, subscription.endpoint)
      )
    )
  if (result === "gone") {
    yield* removePushSubscriptionEffect(userId, subscription.endpoint)
    return yield* ExternalServiceError.make({
      message: "The push service no longer knows this device",
      service: "web-push",
    })
  }
})

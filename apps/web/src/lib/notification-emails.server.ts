import { createHash } from "node:crypto"

import type { RowDataPacket } from "mysql2/promise"
import { Clock, Duration, Effect, Schema } from "effect"
import { Activity, DurableClock } from "effect/workflow"

import { Database } from "@/effect/database"
import { sendEmail } from "@/effect/email"
import { loadNotificationPreferencesEffect } from "@/effect/notification-preferences"
import { listNotificationsEffect } from "@/effect/notifications"
import { forkAppEffect, reportAppError } from "@/effect/runtime"
import { NotificationEmail } from "@/emails/notification-email"
import { accountPolicyFromRow, isEligibleAccount } from "@/lib/account-policy"
import { alertResource } from "@/lib/alerts"
import { databaseTable } from "@/lib/database-config"
import { kilnPublicUrl } from "@/lib/environment"
import { notificationDetail, notificationTitle } from "@/lib/notification-text"
import {
  isAlertContent,
  notificationResourceKey,
  type NotificationKind,
} from "@/lib/notifications"
import { outsideOperation } from "@/operations/current"
import { durableOperation, startDurableOperation } from "@/operations/durable"

// Emails a person the notifications one minute brought, as an operation: it
// waits for the minute after to pass too, so an outage is one email and what's
// soon read or over isn't one, and is tried again while it fails.

const MINUTE = 60_000

/** When what a minute brought is first emailed. */
const sendsAt = (minute: number) => (minute + 2) * MINUTE

// The wait after each failed attempt.
const RETRY_AFTER: ReadonlyArray<Duration.Input> = [
  "1 minute",
  "5 minutes",
  "30 minutes",
  "2 hours",
]

const Ended = Schema.Literals(["sent", "skipped"])
const Attempted = Schema.Literals(["failed", ...Ended.literals])

const Waiting = Schema.Struct({ minute: Schema.Number, userId: Schema.String })

export const emailNotifications = durableOperation({
  error: Schema.String,
  input: Waiting,
  kind: "notification.email",
  run: (waiting) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const first = Math.max(0, sendsAt(waiting.minute) - now)
      for (const [attempt, duration] of [first, ...RETRY_AFTER].entries()) {
        yield* DurableClock.sleep({ duration, name: `wait/${attempt}` })
        const outcome = yield* Activity.make({
          name: `send/${attempt}`,
          success: Attempted,
          execute: sendWaiting(waiting),
        })
        if (outcome !== "failed") return outcome
      }
      return yield* Effect.fail("No attempt to send it worked")
    }),
  success: Ended,
  version: 1,
})

/** Starts emailing the users what's new to them, for those who want it. */
export function emailNewNotifications(userIds: ReadonlyArray<string>): void {
  outsideOperation(() =>
    forkAppEffect(
      "notifications.email.start",
      startEmails(userIds).pipe(
        Effect.catch((error) =>
          Effect.sync(() =>
            reportAppError(error, { operation: "notifications.email" })
          )
        )
      )
    )
  )
}

const startEmails = Effect.fnUntraced(function* (
  userIds: ReadonlyArray<string>
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const rows = yield* database.queryRows<
    RowDataPacket & {
      created_at: number | string
      kind: NotificationKind
      user_id: string
    }
  >(
    "notifications.email.new",
    `SELECT user_id, kind, created_at FROM ${databaseTable("notification")}
      WHERE user_id IN (${userIds.map(() => "?").join(", ")})
        AND created_at >= ? AND read_at IS NULL AND dismissed_at IS NULL`,
    [...userIds, now - MINUTE]
  )
  const preferences = yield* loadNotificationPreferencesEffect(userIds)
  // Everything one minute brings a person shares the operation.
  const waiting = new Map<string, typeof Waiting.Type>()
  for (const { created_at, kind, user_id: userId } of rows) {
    if (!preferences.get(userId)?.kinds[kind]?.email) continue
    const minute = Math.floor(Number(created_at) / MINUTE)
    waiting.set(`${userId}/${minute}`, { minute, userId })
  }
  for (const [idempotencyKey, input] of waiting)
    yield* startDurableOperation(emailNotifications, input, { idempotencyKey })
})

/**
 * One attempt: sends what the minute brought that the person can still see in
 * their inbox, hasn't read, and wants emailed.
 */
export const sendWaiting = ({ minute, userId }: typeof Waiting.Type) =>
  Effect.gen(function* () {
    const database = yield* Database
    const [account] = yield* database.queryRows<
      RowDataPacket &
        Parameters<typeof accountPolicyFromRow>[0] & {
          email: string
          role: string | null
        }
    >(
      "notifications.email.account",
      `SELECT email, role, status, statusExpiresAt, emailVerifiedAt,
              manuallyVerifiedAt, legacyVerificationRecordedAt
         FROM ${databaseTable("user")} WHERE id = ?`,
      [userId]
    )
    if (!account || !isEligibleAccount(accountPolicyFromRow(account)))
      return "skipped" as const
    const preferences = yield* loadNotificationPreferencesEffect([userId])
    const inbox = yield* listNotificationsEffect({
      id: userId,
      isDevelopmentBypass: false,
      role: account.role === "admin" ? "admin" : "user",
    })
    const { kinds, resources } = preferences.get(userId)!
    const waiting = inbox
      .filter(({ content, createdAt, readAt }) => {
        if (readAt !== null || Math.floor(createdAt / MINUTE) !== minute)
          return false
        // Off in Kiln is off everywhere, whatever email was set to.
        if (!kinds[content.kind].inbox || !kinds[content.kind].email)
          return false
        if (!isAlertContent(content)) return true
        const resource = alertResource(content)
        const about = resource && resources[notificationResourceKey(resource)]
        if (about?.kinds[content.kind] === false) return false
        // What was over before its email was due isn't worth one. After that
        // a recovery is, even if the alert's own email failed: it says how
        // long the outage was.
        return (
          content.resolvedAt === null ||
          content.resolvedAt >= sendsAt(Math.floor(content.openedAt / MINUTE))
        )
      })
      .reverse()
    const [first] = waiting
    if (!first) return "skipped" as const
    const only = waiting.length === 1
    const ids = waiting.map(({ id }) => id).join()
    yield* sendEmail({
      // Resend refuses a key it has seen with another email, and what's
      // waiting can change between attempts.
      idempotencyKey: `notifications/${createHash("sha256").update(ids).digest("hex")}`,
      react: NotificationEmail({
        hearthUrl: kilnPublicUrl().toString(),
        items: waiting.map(({ content, createdAt }) => ({
          at: createdAt,
          detail: notificationDetail(content),
          title: notificationTitle(content),
        })),
        url: new URL(
          only ? `/notifications/${first.id}` : "/notifications",
          kilnPublicUrl()
        ).toString(),
      }),
      subject: only
        ? notificationTitle(first.content)
        : `${waiting.length} new notifications`,
      to: account.email,
    })
    return "sent" as const
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        reportAppError(error, { operation: "notifications.email" })
        return "failed" as const
      })
    ),
    Effect.withSpan("Notifications.email")
  )

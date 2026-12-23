import { assert, layer } from "@effect/vitest"
import { Clock, Effect } from "effect"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { EmailTransport } from "@/effect/email"
import { saveNotificationPreferencesEffect } from "@/effect/notification-preferences"
import {
  markNotificationsReadEffect,
  notifyUsersEffect,
} from "@/effect/notifications"
import { sendWaiting } from "@/lib/notification-emails.server"
import {
  notificationResourceKey,
  type NotificationContent,
} from "@/lib/notifications"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser } from "@/test/seed"

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "re_test")
  vi.stubEnv("RESEND_FROM_EMAIL", "kiln@example.com")
})
afterEach(() => {
  vi.unstubAllEnvs()
})

const goOffline = (name: string, resolvedAt: number | null = null) =>
  notifyUsersEffect(["admin", "member"], `alert:${name}`, {
    alertId: name,
    detail: null,
    kind: "relay.offline",
    openedAt: 0,
    resolvedAt,
    resource: { id: name, name, relayId: name, type: "relay" },
  } satisfies NotificationContent)

describeMysql("notification emails", () => {
  layer(TestDatabase)((it) => {
    it.effect("hold what's unread, wanted and still theirs to see", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const verified = { emailVerifiedAt: new Date(0) }
        yield* insertUser("admin", { ...verified, role: "admin" })
        yield* insertUser("member", verified)
        const sent: Array<string> = []
        let down = true
        const send = (userId: string) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              sendWaiting({ minute: Math.floor(now / 60_000), userId })
            ),
            Effect.provideService(EmailTransport, async (email) => {
              if (down) throw new Error("Down")
              sent.push(email.text)
            })
          )

        yield* goOffline("Frankfurt")
        yield* goOffline("Helsinki")
        assert.strictEqual(yield* send("admin"), "failed")
        down = false
        assert.strictEqual(yield* send("admin"), "sent")
        assert.lengthOf(sent, 1)
        assert.include(sent[0], "Frankfurt")
        assert.include(sent[0], "Helsinki")
        // Someone without access to either Relay.
        assert.strictEqual(yield* send("member"), "skipped")

        const admin = {
          id: "admin",
          isDevelopmentBypass: false,
          role: "admin",
        } as const
        yield* markNotificationsReadEffect(admin, "all")
        assert.strictEqual(yield* send("admin"), "skipped")

        // Back before its alert was emailed, then after.
        yield* goOffline("Lisbon", 119_000)
        assert.strictEqual(yield* send("admin"), "skipped")
        yield* goOffline("Madrid", 120_000)
        assert.strictEqual(yield* send("admin"), "sent")
        assert.notInclude(sent[1], "Lisbon")
        yield* markNotificationsReadEffect(admin, "all")

        yield* goOffline("Oslo")
        const oslo = { id: "Oslo", relayId: "Oslo", type: "relay" } as const
        const mute = (kinds: { "relay.offline"?: false }) =>
          saveNotificationPreferencesEffect("admin", {
            resources: {
              [notificationResourceKey(oslo)]: {
                kinds,
                name: "Oslo",
                type: "relay",
              },
            },
          })
        yield* mute({ "relay.offline": false })
        assert.strictEqual(yield* send("admin"), "skipped")
        yield* mute({})
        for (const off of [{ email: false }, { inbox: false }]) {
          const choice = { email: true, inbox: true, push: true, ...off }
          yield* saveNotificationPreferencesEffect("admin", {
            kinds: { "relay.offline": choice },
          })
          assert.strictEqual(yield* send("admin"), "skipped")
        }
      })
    )
  })
})

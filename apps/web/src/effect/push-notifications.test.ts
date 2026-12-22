import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import {
  clearNotificationsEffect,
  markNotificationsReadEffect,
  notifyUsersEffect,
  listNotificationsEffect,
  dismissNotificationEffect,
  acknowledgeNotificationsSeenEffect,
} from "@/effect/notifications"
import {
  nextPushDueEffect,
  WebPush,
  pushPendingNotificationsEffect,
  savePushSubscriptionEffect,
  vapidKeysEffect,
} from "@/effect/push-notifications"
import { databaseTableName } from "@/lib/database-config"
import type { NotificationContent } from "@/lib/notifications"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser, selectRows } from "@/test/seed"

const firstSecret = `1:${"s".repeat(32)}`
const secondSecret = `2:${"t".repeat(32)}`
vi.stubEnv("BETTER_AUTH_SECRETS", firstSecret)

// A verified account that may read its inbox.
const insertMember = (id: string, row: Record<string, string | Date> = {}) =>
  insertUser(id, { emailVerifiedAt: new Date(0), ...row })

const removed: NotificationContent = {
  actorName: "Owner",
  kind: "access.removed",
  resource: {
    id: "inst-a",
    name: "Survival",
    relayId: "relay-a",
    type: "instance",
  },
}

const subscription = (name: string) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
  keys: { auth: "auth", p256dh: "p256dh" },
})

const insertSession = (id: string, userId: string, expiresAt: number) =>
  insertRows("session", {
    id,
    expiresAt: new Date(expiresAt),
    token: `token-${id}`,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    userId,
  })

// The push service, recording what it was asked to deliver.
function fakePushService() {
  const sent: Array<{
    close: ReadonlyArray<string> | undefined
    endpoint: string
    title: string
    tag: string
    renotify?: boolean
    url: string
    body: string | undefined
  }> = []
  const layer = Layer.succeed(
    WebPush,
    WebPush.of({
      send: (target, message) =>
        Effect.sync(() => {
          sent.push({
            close: message.close,
            endpoint: target.endpoint,
            title: message.title,
            tag: message.tag,
            renotify: message.renotify,
            url: message.url,
            body: message.body,
          })
          return "delivered" as const
        }),
    })
  )
  return { layer, sent }
}

// A push waits this long for an open tab to show it first.
const pushDelay = TestClock.adjust("5 seconds")

const subscriptionEndpoints = Effect.map(
  selectRows<{ endpoint: string }>("push_subscription"),
  (rows) => rows.map((row) => row.endpoint).sort()
)

const viewer = (id: string, role: "admin" | "user" = "user") => ({
  id,
  isDevelopmentBypass: false,
  role,
})

describeMysql("push notifications", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "reading and clearing the personal inbox leaves admin alerts unread",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* TestClock.setTime(1_000_000)
          const admin = viewer("alice", "admin")
          const personal = { ...admin, adminView: "personal" as const }
          yield* insertMember(admin.id, { role: "admin" })
          yield* notifyUsersEffect([admin.id], "direct", removed)
          yield* notifyUsersEffect([admin.id], "other", {
            kind: "instance.image-update",
            image: "mysql:8",
            digest: "v1",
            resource: removed.resource,
          })
          const inbox = yield* listNotificationsEffect(personal)
          assert.deepEqual(
            inbox.map((row) => row.content.kind),
            ["access.removed"]
          )
          yield* markNotificationsReadEffect(personal, "all")
          yield* clearNotificationsEffect(personal, 1_000_000)
          const remaining = yield* listNotificationsEffect(admin)
          assert.deepEqual(
            remaining.map((row) => [row.content.kind, row.readAt]),
            [["instance.image-update", null]]
          )
        })
    )
    it.effect(
      "announces a release once across sweeps until the last unread member settles",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* TestClock.setTime(1_000_000)
          yield* insertMember("alice")
          yield* insertSession("session", "alice", 10_000_000)
          yield* savePushSubscriptionEffect(
            "alice",
            "session",
            subscription("alice")
          )
          const push = fakePushService()
          const sweep = (id: string, digest: string) =>
            Effect.gen(function* () {
              yield* notifyUsersEffect(["alice"], id, {
                kind: "instance.image-update",
                image: "mysql:8",
                digest,
                resource: { id, type: "database", name: id, relayId: "relay" },
              })
              yield* TestClock.adjust("5 minutes")
              yield* pushPendingNotificationsEffect().pipe(
                Effect.provide(push.layer)
              )
            })
          yield* sweep("one", "v1")
          yield* sweep("two", "v1")
          assert.strictEqual(push.sent.length, 1)
          const rows = yield* listNotificationsEffect(viewer("alice"))
          assert.strictEqual(rows.length, 2)
          yield* sweep("three", "v2")
          assert.strictEqual(push.sent.length, 2)
          for (const row of rows)
            yield* dismissNotificationEffect("alice", row.id)
          yield* sweep("four", "v1")
          assert.strictEqual(push.sent.length, 3)
        })
    )
    it.effect(
      "coalesces due updates per user while preserving individual reads and dismissals",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* TestClock.setTime(1_000_000)
          const push = fakePushService()
          const deliver = pushPendingNotificationsEffect().pipe(
            Effect.provide(push.layer)
          )
          for (const user of ["alice", "bob"]) {
            yield* insertMember(user)
            yield* insertSession(user, user, 2_000_000)
            yield* savePushSubscriptionEffect(user, user, subscription(user))
          }
          const offer = (name: string): NotificationContent => ({
            kind: "instance.image-update",
            image: "mysql:8",
            digest: "target",
            resource: { type: "database", id: name, name, relayId: "relay" },
          })
          yield* notifyUsersEffect(["alice", "bob"], "one", offer("one"))
          yield* notifyUsersEffect(["alice"], "other", removed)
          yield* TestClock.adjust("1 second")
          yield* notifyUsersEffect(["alice"], "two", offer("private"))
          yield* notifyUsersEffect(["alice"], "seen", offer("seen"))
          const rows = yield* listNotificationsEffect(viewer("alice"))
          const seen = rows.find(
            (row) =>
              row.content.kind === "instance.image-update" &&
              row.content.resource.name === "seen"
          )
          assert.isDefined(seen)
          yield* acknowledgeNotificationsSeenEffect("alice", [seen.id])
          yield* TestClock.adjust("4 seconds")
          yield* deliver
          assert.deepStrictEqual(
            push.sent.map((row) => row.endpoint),
            [subscription("alice").endpoint]
          )
          const next = yield* nextPushDueEffect()
          assert.isNotNull(next)
          yield* TestClock.setTime(next)
          yield* deliver
          const messages = push.sent.slice(1)
          assert.strictEqual(messages.length, 2)
          const summary = messages.find(
            (row) => row.endpoint === subscription("alice").endpoint
          )
          const single = messages.find(
            (row) => row.endpoint === subscription("bob").endpoint
          )
          assert.isDefined(summary)
          assert.isDefined(single)
          assert.isTrue(summary.renotify)
          assert.include(summary.url, "review=instance.image-update")
          assert.include(summary.body ?? "", "2 databases")
          assert.notInclude(single.body ?? "", "private")
          const bob = yield* listNotificationsEffect(viewer("bob"))
          assert.strictEqual(single.url, `/notifications/${bob[0]?.id}`)
          const offers = rows.filter(
            (row) =>
              row.content.kind === "instance.image-update" && row.id !== seen.id
          )
          for (const [index, offer] of offers.entries()) {
            yield* dismissNotificationEffect("alice", offer.id)
            yield* notifyUsersEffect(["alice"], "removed:" + index, removed)
            yield* pushDelay
            yield* deliver
            assert.strictEqual(
              push.sent.at(-1)?.close?.includes(summary.tag),
              index === offers.length - 1
            )
          }
        })
    )
    it.effect(
      "pushes each new notification once, only to signed-in devices",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertMember("user-a")
          yield* insertMember("user-b")
          yield* TestClock.setTime(1_000_000)
          yield* insertSession("session-a", "user-a", 2_000_000)
          yield* insertSession("expired-a", "user-a", 500_000)
          yield* savePushSubscriptionEffect(
            "user-a",
            "session-a",
            subscription("phone")
          )
          yield* savePushSubscriptionEffect(
            "user-a",
            "expired-a",
            subscription("old-laptop")
          )
          yield* savePushSubscriptionEffect(
            "user-a",
            "signed-out",
            subscription("tablet")
          )
          const push = fakePushService()

          yield* notifyUsersEffect(["user-a", "user-b"], "removed:1", removed)
          yield* pushDelay
          yield* pushPendingNotificationsEffect().pipe(
            Effect.provide(push.layer)
          )
          // Another pass, as by a second Hearth, finds nothing left.
          yield* pushPendingNotificationsEffect().pipe(
            Effect.provide(push.layer)
          )

          assert.deepStrictEqual(
            push.sent.map(({ endpoint }) => endpoint),
            [subscription("phone").endpoint]
          )
          // Devices whose sign-in ended stop getting pushes for good.
          assert.deepStrictEqual(yield* subscriptionEndpoints, [
            subscription("phone").endpoint,
          ])
        })
    )

    it.effect("pushes nothing to an account that was disabled", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertMember("user-a")
        yield* TestClock.setTime(1_000_000)
        yield* insertSession("session-a", "user-a", 2_000_000)
        yield* savePushSubscriptionEffect(
          "user-a",
          "session-a",
          subscription("phone")
        )
        const push = fakePushService()

        yield* notifyUsersEffect(["user-a"], "removed:1", removed)
        yield* pushDelay
        // Disabling an account leaves its sessions in place.
        yield* SqlClient.SqlClient.pipe(
          Effect.flatMap(
            (sql) =>
              sql`UPDATE ${sql(databaseTableName("user"))} SET status = 'disabled' WHERE id = 'user-a'`
          )
        )
        yield* pushPendingNotificationsEffect().pipe(Effect.provide(push.layer))

        assert.deepStrictEqual(push.sent, [])
        // The device is kept for when the account is enabled again.
        assert.deepStrictEqual(yield* subscriptionEndpoints, [
          subscription("phone").endpoint,
        ])
      })
    )

    it.effect("keeps its keys when Hearth's secret is replaced", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("BETTER_AUTH_SECRETS", firstSecret)
        const created = yield* vapidKeysEffect()

        // A new secret is added, then the old one retired.
        vi.stubEnv("BETTER_AUTH_SECRETS", `${secondSecret},${firstSecret}`)
        yield* vapidKeysEffect()
        vi.stubEnv("BETTER_AUTH_SECRETS", secondSecret)
        const afterRotation = yield* vapidKeysEffect()

        assert.deepStrictEqual(afterRotation, created)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => vi.stubEnv("BETTER_AUTH_SECRETS", firstSecret))
        )
      )
    )
  })
})

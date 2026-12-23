import { createHmac } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, expect, test, vi } from "vite-plus/test"

import { AlertChannelTransport } from "@/alerts/channels/http.server"
import type { AlertCondition } from "@/alerts/decisions"
import {
  addAlertChannelEffect,
  changeAlertChannelEffect,
  deliverAlertsEffect,
  listAlertChannelsEffect,
  nextAlertDeliveryEffect,
  testAlertChannelEffect,
} from "@/effect/alert-channels"
import {
  deleteAlertsEffect,
  endAlertEffect,
  openAlertEffect,
  openAlertsEffect,
  updateAlertEffect,
} from "@/effect/alerts"
import { disposeAppRuntime } from "@/effect/runtime"
import { readChannelUrl } from "@/lib/alert-channels"
import type { AlertKind } from "@/lib/notifications"
import type {
  PublicHttpsAnswer,
  PublicHttpsRequest,
} from "@/lib/public-https.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertUser } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

const token = "t".repeat(68)
const discordUrl = `https://discord.com/api/webhooks/123456789012345678/${token}`
const relayId = "relay0000001"

test("only a Discord webhook's own address is taken for one", () => {
  const typeOf = (url: string) => {
    const read = readChannelUrl(url)
    return "type" in read ? read.type : null
  }
  expect(typeOf(discordUrl)).toBe("discord")
  expect(typeOf(`${discordUrl}?thread_id=123456789012345678`)).toBe("discord")
  expect(typeOf("https://discord.com/channels/1/2")).toBeNull()
  expect(typeOf(discordUrl.replace("discord.com", "discord.com.evil.io"))).toBe(
    "webhook"
  )
  expect(typeOf(discordUrl.replace("https:", "http:"))).toBeNull()
  expect(typeOf("https://user:pass@example.com/hook")).toBeNull()
})

// Discord and whatever takes webhooks, as far as Kiln can tell: the messages
// that are there, and what was posted.
function services() {
  const messages = new Map<string, string>()
  const posted: Array<PublicHttpsRequest & { body: string }> = []
  const state = { down: false, status: 0 }
  const answer = (status: number, body: unknown): PublicHttpsAnswer => ({
    body: JSON.stringify(body),
    headers: {},
    status,
  })
  const text = ({ body }: PublicHttpsRequest) =>
    typeof body === "string" ? body : Buffer.from(body ?? []).toString("utf8")
  const transport = async (request: PublicHttpsRequest) => {
    if (state.down) throw new Error(`connect ECONNREFUSED ${request.url}`)
    if (state.status) return answer(state.status, {})
    if (request.url.hostname !== "discord.com") {
      posted.push({ ...request, body: text(request) })
      return answer(204, null)
    }
    if (request.method === "GET") return answer(200, { name: "Ops" })
    if (request.method === "POST") {
      const id = String(messages.size + 1)
      messages.set(id, text(request))
      return answer(200, { id })
    }
    const id = request.url.pathname.split("/").at(-1) ?? ""
    if (!messages.has(id)) return answer(404, { code: 10_008 })
    messages.set(id, text(request))
    return answer(200, { id })
  }
  return {
    messages,
    posted,
    state,
    /** What Discord shows of alerts, past the hello. */
    shown: () => [...messages.values()].slice(1),
    provide: Effect.provideService(AlertChannelTransport, transport),
  }
}

const condition = (
  kind: "instance.unreachable" | "relay.offline",
  id: string,
  name: string,
  toldBy: ReadonlyArray<string> = []
): AlertCondition => {
  const common = { key: `${kind}:${id}`, news: true, toldBy }
  return kind === "relay.offline"
    ? {
        ...common,
        subject: {
          detail: null,
          kind,
          resource: { id, name, relayId, type: "relay" },
        },
      }
    : {
        ...common,
        subject: {
          detail: "HTTP 502",
          kind,
          resource: { id, name, relayId, type: "app" },
          url: "https://shop.example.com",
        },
      }
}
const shop = condition("instance.unreachable", "app000000001", "Shop")

const end = (kind: AlertKind, recovered = true) =>
  Effect.gen(function* () {
    const open = yield* openAlertsEffect([kind])
    for (const alert of open.values()) yield* endAlertEffect(alert, recovered)
  })

const add = (url: string, scope: "instance" | "kiln" | null = null) =>
  addAlertChannelEffect(crypto.randomUUID(), "admin", { name: "", scope, url })

const setup = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"))
  yield* insertUser("admin", { role: "admin" })
  yield* insertRelay(relayId, { name: "Frankfurt" })
  return services()
})

describeMysql("alert channels", () => {
  layer(TestDatabase, { timeout: "300 seconds" })((it) => {
    it.effect("keeps one Discord message per alert, and closes it", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          yield* add(discordUrl)
          yield* openAlertEffect(shop)
          yield* deliverAlertsEffect()
          assert.lengthOf(service.shown(), 1)
          assert.include(service.shown()[0], "Shop")
          assert.include(service.shown()[0], "Frankfurt")

          yield* TestClock.adjust("4 minutes")
          yield* end("instance.unreachable")
          yield* deliverAlertsEffect()
          assert.lengthOf(service.shown(), 1)
          assert.include(service.shown()[0], "Shop is reachable again")
          assert.isNull(yield* nextAlertDeliveryEffect())
        }).pipe(service.provide)
      })
    )

    it.effect("closes the message of an alert deleted with its App", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          yield* add(discordUrl)
          yield* openAlertEffect(shop)
          yield* deliverAlertsEffect()
          yield* deleteAlertsEffect({
            id: "app000000001",
            kind: "app",
            relayId,
          })
          yield* deliverAlertsEffect()
          assert.lengthOf(service.shown(), 1)
          assert.include(service.shown()[0], "No longer applies")
        }).pipe(service.provide)
      })
    )

    it.effect("tries again after an outage, without telling old news", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          yield* add(discordUrl)
          service.state.down = true
          yield* openAlertEffect(shop)
          yield* openAlertEffect(
            condition("relay.offline", relayId, "Frankfurt")
          )
          yield* deliverAlertsEffect()
          const {
            channels: [failing],
          } = yield* listAlertChannelsEffect()
          assert.isNotNull(failing?.failure)
          // Shown to people, so it can't carry the webhook's token.
          assert.notInclude(failing?.failure?.message, token)

          // One is over before Discord is back; the other still matters.
          yield* end("instance.unreachable")
          service.state.down = false
          yield* TestClock.adjust("1 minute")
          yield* deliverAlertsEffect()
          assert.lengthOf(service.shown(), 1)
          assert.include(service.shown()[0], "Relay")
          const {
            channels: [working],
          } = yield* listAlertChannelsEffect()
          assert.isNull(working?.failure)
        }).pipe(service.provide)
      })
    )

    it.effect("tells a channel what explains an alert, not both", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          yield* add(discordUrl)
          // This one isn't told of Relays, so the App is news to it.
          yield* add("https://hooks.example.com/kiln", "instance")
          const relay = condition("relay.offline", relayId, "Frankfurt")
          yield* openAlertEffect(relay)
          yield* deliverAlertsEffect()
          yield* openAlertEffect({ ...shop, toldBy: [relay.key] })
          yield* deliverAlertsEffect()
          assert.lengthOf(service.shown(), 1)
          assert.deepEqual(
            service.posted.map(({ body }) => JSON.parse(body).type),
            ["webhook.test", "alert.opened"]
          )
        }).pipe(service.provide)
      })
    )

    it.effect(
      "keeps what moved to Kiln's scope from an Instances channel",
      () =>
        Effect.gen(function* () {
          const service = yield* setup
          yield* Effect.gen(function* () {
            yield* add(discordUrl, "instance")
            const subject = {
              detail: "Exit code 1",
              kiln: false,
              kind: "schedule.failed",
              name: "Nightly",
              scheduleId: "schedule-1",
            } as const
            yield* openAlertEffect({ key: "nightly", news: true, subject })
            yield* deliverAlertsEffect()
            const [alert] = (yield* openAlertsEffect([
              "schedule.failed",
            ])).values()
            if (!alert) return assert.fail("It isn't open")
            yield* updateAlertEffect(alert, {
              ...subject,
              detail: "Kiln's own secret",
              kiln: true,
            })
            yield* deliverAlertsEffect()
            assert.lengthOf(service.shown(), 1)
            assert.notInclude(service.shown()[0], "Kiln's own secret")
            assert.isNull(yield* nextAlertDeliveryEffect())
          }).pipe(service.provide)
        })
    )

    it.effect("sends a channel nothing more of a scope it was taken off", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          const { id } = yield* add("https://hooks.example.com/kiln")
          yield* openAlertEffect(shop)
          yield* openAlertEffect(
            condition("instance.unreachable", "app000000003", "Back")
          )
          yield* deliverAlertsEffect()
          const open = yield* openAlertsEffect(["instance.unreachable"])
          for (const [key, alert] of open) {
            const said = { ...alert, detail: "Said since" }
            yield* updateAlertEffect(alert, said)
            // One is over before the channel heard any of it.
            if (key !== shop.key) yield* endAlertEffect(said, true)
          }
          yield* openAlertEffect(
            condition("instance.unreachable", "app000000002", "Untold")
          )
          yield* changeAlertChannelEffect({
            id,
            mentions: { critical: [], warning: [] },
            name: "Ops",
            scope: "kiln",
          })
          yield* deliverAlertsEffect()
          const bodies = service.posted.map(({ body }) => body)
          assert.deepEqual(
            bodies.map((body) => JSON.parse(body).type),
            [
              "webhook.test",
              "alert.opened",
              "alert.opened",
              "alert.resolved",
              "alert.resolved",
            ]
          )
          assert.notInclude(bodies.join(), "Said since")
          assert.isNull(yield* nextAlertDeliveryEffect())
        }).pipe(service.provide)
      })
    )

    it.effect("signs what it posts", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          const added = yield* add("https://hooks.example.com/kiln")
          yield* openAlertEffect(shop)
          yield* deliverAlertsEffect()
          yield* end("instance.unreachable")
          yield* deliverAlertsEffect()

          const key = Buffer.from(
            added.signingSecret?.replace("whsec_", "") ?? "",
            "base64"
          )
          const [, opened, resolved] = service.posted
          for (const request of [opened, resolved]) {
            const headers = request?.headers ?? {}
            const signed = `${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${request?.body}`
            assert.strictEqual(
              headers["webhook-signature"],
              `v1,${createHmac("sha256", key).update(signed).digest("base64")}`
            )
          }
          const body = JSON.parse(resolved?.body ?? "")
          assert.strictEqual(body.type, "alert.resolved")
          assert.strictEqual(body.data.outcome, "recovered")
          assert.notStrictEqual(
            opened?.headers?.["webhook-id"],
            resolved?.headers?.["webhook-id"]
          )
        }).pipe(service.provide)
      })
    )

    it.effect("refuses to send to one address twice", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          yield* add(discordUrl)
          yield* Effect.flip(
            add(
              discordUrl.replace("discord.com/api", "ptb.discord.com/api/v10")
            )
          )
          assert.lengthOf((yield* listAlertChannelsEffect()).channels, 1)
          // Nor does it say hello there again.
          assert.strictEqual(service.messages.size, 1)
        }).pipe(service.provide)
      })
    )

    it.effect("stops trying a webhook that was deleted", () =>
      Effect.gen(function* () {
        const service = yield* setup
        yield* Effect.gen(function* () {
          yield* add(discordUrl)
          service.state.status = 404
          yield* openAlertEffect(shop)
          yield* deliverAlertsEffect()
          assert.isNull(yield* nextAlertDeliveryEffect())
          const {
            channels: [channel],
          } = yield* listAlertChannelsEffect()
          assert.isNotNull(channel?.failure)
          // Nor does a test that fails otherwise start it again.
          service.state.status = 503
          yield* Effect.flip(testAlertChannelEffect(channel?.id ?? ""))
          yield* openAlertEffect(
            condition("relay.offline", relayId, "Frankfurt")
          )
          assert.isNull(yield* nextAlertDeliveryEffect())
        }).pipe(service.provide)
      })
    )
  })
})

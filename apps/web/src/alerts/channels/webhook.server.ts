import { createHmac, randomBytes, randomUUID } from "node:crypto"

import { instanceKind } from "@workspace/contracts/instance-kind"
import { Clock, Effect, Schema } from "effect"

import {
  AlertChannelError,
  type AlertConnector,
  type AlertReport,
} from "@/alerts/channels/connector"
import {
  problemOf,
  requestChannel,
  retryAfterMs,
} from "@/alerts/channels/http.server"
import { alertResource, alertSeverity } from "@/lib/alerts"
import { kilnPublicUrl } from "@/lib/environment"
import { notificationHref } from "@/lib/notification-links"
import { alertTitle } from "@/lib/notification-text"

// Alerts as signed JSON to any address, the way Standard Webhooks describes
// (https://www.standardwebhooks.com), so what receives them can check them
// with a library it already has. What it sends is documented for people to
// build on (apps/marketing/content/notifications.md): only add to it.

const Address = Schema.Struct({ secret: Schema.String, url: Schema.String })
type Address = typeof Address.Type

const SECRET_PREFIX = "whsec_"

interface WebhookEvent {
  readonly data: unknown
  /** The same however often it's tried, so a repeat can be told. */
  readonly id: string
  readonly timestamp: number
  readonly type: "alert.opened" | "alert.resolved" | "webhook.test"
}

const post = Effect.fnUntraced(function* (
  { secret, url: address }: Address,
  { data, id, timestamp, type }: WebhookEvent
) {
  const url = new URL(address)
  const body = JSON.stringify({
    type,
    timestamp: new Date(timestamp).toISOString(),
    data,
  })
  const sentAt = Math.floor((yield* Clock.currentTimeMillis) / 1_000)
  const signature = createHmac(
    "sha256",
    Buffer.from(secret.slice(SECRET_PREFIX.length), "base64")
  )
    .update(`${id}.${sentAt}.${body}`)
    .digest("base64")
  const answer = yield* requestChannel({
    body,
    headers: {
      "webhook-id": id,
      "webhook-signature": `v1,${signature}`,
      "webhook-timestamp": String(sentAt),
    },
    method: "POST",
    url,
  })
  if (answer.status >= 200 && answer.status < 300) return null
  return {
    error: AlertChannelError.make({
      // Gone is how it says it wants no more.
      message:
        answer.status === 410
          ? "It answered HTTP 410, so Kiln stopped sending alerts. Send a test to start again."
          : `It answered HTTP ${answer.status}.`,
      permanent: answer.status === 410,
      problem: problemOf(answer),
      retryAfterMs: retryAfterMs(answer),
    }),
    status: answer.status,
  }
})

/** How a service that checks signatures answers one it can't verify. */
const unverified: ReadonlySet<number> = new Set([400, 401, 403])

const deliver = Effect.fnUntraced(function* (
  address: Address,
  event: WebhookEvent
) {
  const refusal = yield* post(address, event)
  if (refusal) return yield* refusal.error
})

const testEvent = Clock.currentTimeMillis.pipe(
  Effect.map((timestamp): WebhookEvent => ({
    data: { url: new URL("/monitoring/alerts", kilnPublicUrl()).toString() },
    id: `test_${randomUUID()}`,
    timestamp,
    type: "webhook.test",
  }))
)

function alertEvent({ alert, outcome, relayName }: AlertReport): WebhookEvent {
  const { detail, subject, title } = alertTitle(alert)
  const { alertId, kind, openedAt, resolvedAt } = alert
  const resource = alertResource(alert)
  const state = resolvedAt === null ? "opened" : "resolved"
  return {
    data: {
      id: alertId,
      kind,
      severity: alertSeverity(kind),
      subject,
      title,
      detail,
      outcome,
      resource: resource && {
        id: resource.id,
        kind: instanceKind(resource.type),
        name: resource.name,
      },
      relay: resource && { id: resource.relayId, name: relayName },
      openedAt: new Date(openedAt).toISOString(),
      resolvedAt: resolvedAt && new Date(resolvedAt).toISOString(),
      url: new URL(
        notificationHref(alert, true) ?? "/monitoring/alerts",
        kilnPublicUrl()
      ).toString(),
    },
    id: `${alertId}_${state}`,
    timestamp: resolvedAt ?? openedAt,
    type: `alert.${state}`,
  }
}

export const webhookConnector: AlertConnector<Address> = {
  type: "webhook",
  address: Address,
  identity: (url) => url.toString(),
  connect: Effect.fnUntraced(function* (url) {
    const secret = `${SECRET_PREFIX}${randomBytes(32).toString("base64")}`
    const address = { secret, url: url.toString() }
    const refusal = yield* post(address, yield* testEvent)
    // It can't check a signature before someone gives it the secret.
    if (refusal && !unverified.has(refusal.status)) return yield* refusal.error
    return {
      address,
      name: url.hostname,
      refusal: refusal?.error ?? null,
      signingSecret: secret,
    }
  }),
  test: (address) =>
    testEvent.pipe(Effect.flatMap((event) => deliver(address, event))),
  send: (address, report) =>
    deliver(address, alertEvent(report)).pipe(Effect.as(null)),
}

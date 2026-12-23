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

const deliver = Effect.fnUntraced(function* (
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
  if (answer.status >= 200 && answer.status < 300) return
  return yield* AlertChannelError.make({
    message: `${url.hostname} answered HTTP ${answer.status}.`,
    // Gone, which is how it says it wants no more.
    permanent: answer.status === 410,
    problem: problemOf(answer),
    retryAfterMs: retryAfterMs(answer),
  })
})

const test = Effect.fnUntraced(function* (address: Address) {
  yield* deliver(address, {
    data: { url: new URL("/monitoring/alerts", kilnPublicUrl()).toString() },
    id: `test_${randomUUID()}`,
    timestamp: yield* Clock.currentTimeMillis,
    type: "webhook.test",
  })
})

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
    yield* test(address)
    return { address, name: url.hostname, signingSecret: secret }
  }),
  test,
  send: (address, report) =>
    deliver(address, alertEvent(report)).pipe(Effect.as(null)),
}

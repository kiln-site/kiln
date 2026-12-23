import { isIP } from "node:net"

import { logException } from "@workspace/telemetry"
import { Cause, Effect, Schedule } from "effect"

import {
  getGitHubWebhookUrlEffect,
  setGitHubWebhookUrlEffect,
} from "@/effect/github-api"
import {
  loadGitHubConnectionCredentialEffect,
  loadGitHubConnectionsEffect,
} from "@/effect/github-sync"
import { forkAppWorker } from "@/effect/runtime"
import { kilnPublicUrl } from "@/lib/environment"
import { githubConnectionKey } from "@/lib/github-lanes"
import { shared } from "@/operations/lanes"
import { inLanes } from "@/operations/operation"

// Each connected GitHub App keeps the address it was created with, and
// Kiln's can change, so Hearth moves their webhooks with it.

const webhookPath = "/api/github/webhook"

/** Where a connected app's webhooks go. */
export const githubWebhookUrl = (hearthUrl: URL) =>
  new URL(webhookPath, hearthUrl).toString()

/**
 * Whether GitHub can deliver webhooks to Hearth: a public HTTPS address.
 * Elsewhere, connections poll for new commits instead.
 */
export function githubCanReach(url: URL): boolean {
  if (url.protocol !== "https:") return false
  const hostname = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase()
  if (isIP(hostname)) return !privateAddress(hostname)
  return (
    hostname.includes(".") &&
    !/\.(?:local|localhost|internal|lan|home\.arpa|ts\.net)$/u.test(hostname)
  )
}

function privateAddress(address: string): boolean {
  return (
    /^(?:10|127)\./u.test(address) ||
    /^192\.168\./u.test(address) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./u.test(address) ||
    /^169\.254\./u.test(address) ||
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(address) ||
    address === "::1" ||
    /^f[cd]/u.test(address) ||
    /^fe80:/u.test(address)
  )
}

/** Whether GitHub can deliver webhooks to Hearth at the address it has. */
export const githubReachesHearth = () => githubCanReach(kilnPublicUrl())

// GitHub sends a push once, so one made while Hearth was being replaced, or
// while its webhooks went elsewhere, never arrives. Long enough that GitHub
// failing to answer once doesn't leave one missed.
const catchUpSeconds = 5 * 60
// By this process's uptime: as Hearth starts, and again once it has moved an
// app's webhooks or someone updated an app, which may be long after.
let catchUpUntil = catchUpSeconds

/**
 * Which auto-deploying sources Hearth asks for new commits each minute:
 * those that get no webhooks, or every one, as it starts, after it moves an
 * app's webhooks or someone updates an app, and while GitHub can't reach it.
 */
export const polledGitHubSources = (): "every" | "unhooked" =>
  process.uptime() < catchUpUntil || !githubReachesHearth()
    ? "every"
    : "unhooked"

/** Has the next few polls check every source for a push that never came. */
export function catchUpOnPushes(): void {
  catchUpUntil = process.uptime() + catchUpSeconds
}

/**
 * Has GitHub send one connection's webhooks to Kiln's address, when it
 * sends them elsewhere. Whether it did.
 */
export const pointGitHubWebhookEffect = Effect.fn("github.webhook.point")(
  function* (connectionId: string) {
    const url = githubWebhookUrl(kilnPublicUrl())
    yield* Effect.annotateCurrentSpan("github.connection.id", connectionId)
    const connection = yield* loadGitHubConnectionCredentialEffect({
      id: connectionId,
    })
    if ((yield* getGitHubWebhookUrlEffect(connection)) === url) return false
    yield* setGitHubWebhookUrlEffect(connection, url)
    catchUpOnPushes()
    yield* Effect.logInfo("Moved a GitHub App's webhooks to Kiln's address", {
      connectionId,
    })
    return true
  }
)

/**
 * As Hearth starts, which is when it takes up a new address: checks where
 * each connected app sends its webhooks. One GitHub couldn't be asked about
 * is tried again for a day, less and less often.
 */
export function startGitHubWebhooks(): void {
  // Polled instead, until Kiln has an address GitHub reaches.
  if (!githubReachesHearth()) return
  forkAppWorker(
    loadGitHubConnectionsEffect().pipe(
      Effect.retry(retrySchedule),
      Effect.flatMap((connections) =>
        Effect.forEach(
          connections.filter(({ webhookActive }) => webhookActive),
          ({ id }) =>
            // Shared, so it isn't deleted meanwhile.
            inLanes(
              "github.connection.webhook",
              "Checking this GitHub connection's webhook",
              [shared(githubConnectionKey(id))],
              pointGitHubWebhookEffect(id)
            ).pipe(
              Effect.retry(retrySchedule),
              Effect.catchCause((cause) =>
                logException(Cause.squash(cause), {
                  operation: "github.webhook.point",
                  attributes: { "github.connection.id": id },
                })
              )
            ),
          { concurrency: "unbounded", discard: true }
        )
      ),
      Effect.catchCause((cause) =>
        logException(Cause.squash(cause), { operation: "github.webhook.point" })
      )
    )
  )
}

const retrySchedule = Schedule.exponential("30 seconds").pipe(
  Schedule.upTo({ duration: "1 day" })
)

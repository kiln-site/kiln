import { request as requestHttp } from "node:http"
import { request as requestHttps } from "node:https"

import type { KilnSealedPush } from "@workspace/contracts"
import { Effect } from "effect"

import type { DockerContainerInspect } from "./docker-engine.js"
import type { KilnLook } from "./kiln-watch-decisions.js"
import { refused } from "./uptime-check.js"

// What the watch over Kiln asks of the world outside the Relay.

const TIMEOUT_MS = 10_000
// Far more than Hearth's own answer.
const MAX_ANSWER_BYTES = 1_024

const look = (
  state: KilnLook["state"],
  detail: string | null,
  answered = false
): KilnLook => ({ answered, detail, state })

/**
 * Asks Hearth's health address as anyone opening Kiln would reach it. Kiln
 * may be served on a private network, so unlike an App's, any address will do.
 */
export const lookAtAddress = (url: string): Effect.Effect<KilnLook> =>
  Effect.callback<KilnLook>((resume) => {
    const address = new URL("/api/health", url)
    const request = address.protocol === "https:" ? requestHttps : requestHttp
    const asked = request(
      address,
      {
        agent: false,
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
          "User-Agent": "Kiln-Watch",
        },
      },
      (response) => {
        const chunks: Array<Buffer> = []
        let size = 0
        const done = () => {
          response.destroy()
          resume(
            Effect.succeed(
              judgeAnswer(
                response.statusCode ?? 0,
                Buffer.concat(chunks).toString("utf8")
              )
            )
          )
        }
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk)
          size += chunk.length
          if (size > MAX_ANSWER_BYTES) done()
        })
        response.once("end", done)
        response.once("error", done)
      }
    )
    asked.once("error", (cause) => {
      const { detail, state } = refused(cause)
      resume(
        Effect.succeed(
          look(state === "unknown" ? "unknown" : "failing", detail)
        )
      )
    })
    asked.end()
    return Effect.sync(() => asked.destroy())
  }).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT_MS,
      orElse: () =>
        Effect.succeed(
          look("failing", `No answer in ${TIMEOUT_MS / 1000} seconds`)
        ),
    })
  )

function judgeAnswer(status: number, body: string): KilnLook {
  if (status === 200 && /"status"\s*:\s*"ok"/u.test(body))
    return look("working", null, true)
  if (/"status"\s*:\s*"unhealthy"/u.test(body))
    return look("failing", "Hearth can't reach its database", true)
  // A proxy's, for want of a Hearth behind it.
  if (status >= 500 || status === 404)
    return look("failing", `HTTP ${status}`, true)
  // Something in front of Kiln, such as a sign-in page of its own.
  return look("unknown", `HTTP ${status}, which isn't Hearth's answer`, true)
}

/** How Hearth's own container is doing. */
export function lookAtContainer(
  container: Pick<DockerContainerInspect, "State"> | null,
  /** Whether this Relay runs Kiln, and so knows it should be there. */
  expected: boolean
): KilnLook {
  if (!container) {
    return expected
      ? look("failing", "Hearth's container is gone", true)
      : look("unknown", "Hearth's container wasn't found")
  }
  const { ExitCode, Health, Restarting, Running } = container.State
  if (!Running || Restarting) {
    return look("failing", `Hearth stopped with exit code ${ExitCode}`, true)
  }
  switch (Health?.Status) {
    case "unhealthy":
      return look("failing", "Hearth fails its health check", true)
    case "starting":
      return look("unknown", "Hearth is starting")
    default:
      return look("working", null, true)
  }
}

export type KilnPushResult = "delivered" | "failed" | "gone"

/** Hands a push service a message as Hearth sealed it. */
export const sendSealedPush = ({
  body,
  endpoint,
  headers,
}: KilnSealedPush & {
  readonly endpoint: string
}): Effect.Effect<KilnPushResult> =>
  Effect.tryPromise(async () => {
    const response = await fetch(endpoint, {
      body: Buffer.from(body, "base64"),
      headers,
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    await response.body?.cancel()
    return response.status
  }).pipe(
    Effect.map((status): KilnPushResult => {
      if (status >= 200 && status < 300) return "delivered"
      // Too many at once, or trouble of its own, passes. Anything else it
      // refuses, it would refuse again.
      return status === 429 || status >= 500 ? "failed" : "gone"
    }),
    Effect.orElseSucceed((): KilnPushResult => "failed")
  )

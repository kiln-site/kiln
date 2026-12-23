import { request } from "node:https"
import { isIP } from "node:net"

import {
  uptimeChecksPerRequest,
  type UptimeCheck,
  type UptimeCheckResult,
} from "@workspace/contracts"
import { Effect } from "effect"

import { isPublicRemoteAddress } from "./source-policy.js"
import { NO_PUBLIC_ADDRESS, publicLookup } from "./web-reach.js"
import { webRouteAnswer } from "./web-route-check.js"

const CHECK_TIMEOUT_MS = 10_000
// More than any of the proxy's own answers.
const MAX_ANSWER_BYTES = 256

type Outcome = Omit<UptimeCheckResult, "id">

/**
 * Asks each address as a visitor would, from this Relay's network: over the
 * internet only, with its certificate checked. A redirect is an answer, and
 * isn't followed. All at once, so many that don't answer take no longer than
 * one.
 */
export const checkUptime = (checks: ReadonlyArray<UptimeCheck>) =>
  Effect.forEach(
    checks,
    (check) =>
      Effect.map(ask(check), (outcome): UptimeCheckResult => ({
        ...outcome,
        id: check.id,
      })),
    { concurrency: uptimeChecksPerRequest }
  )

const outcome = (
  state: Outcome["state"],
  detail: string | null,
  answer: Partial<Pick<Outcome, "latencyMs" | "status">> = {}
): Outcome => ({ detail, latencyMs: null, state, status: null, ...answer })

const ask = ({
  expectedStatus,
  url: address,
}: UptimeCheck): Effect.Effect<Outcome> =>
  Effect.callback<Outcome>((resume) => {
    const url = new URL(address)
    // Node looks up no name for an address, so `publicLookup` never sees one.
    const host = url.hostname.replace(/^\[|\]$/gu, "")
    if (isIP(host) !== 0 && !isPublicRemoteAddress(host)) {
      resume(Effect.succeed(notPublic))
      return
    }
    const startedAt = performance.now()
    const asked = request(
      url,
      {
        agent: false,
        headers: {
          Accept: "*/*",
          "Cache-Control": "no-cache",
          "User-Agent": "Kiln-Uptime",
        },
        lookup: publicLookup,
      },
      (response) => {
        const latencyMs = Math.round(performance.now() - startedAt)
        const status = response.statusCode ?? 0
        const chunks: Array<Buffer> = []
        let size = 0
        const done = () => {
          response.destroy()
          resume(
            Effect.succeed(
              judge(
                status,
                Buffer.concat(chunks).toString("utf8"),
                expectedStatus,
                latencyMs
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
      resume(Effect.succeed(refused(cause)))
    })
    asked.end()
    return Effect.sync(() => asked.destroy())
  }).pipe(
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT_MS,
      orElse: () =>
        Effect.succeed(
          outcome("down", `No answer in ${CHECK_TIMEOUT_MS / 1000} seconds`)
        ),
    })
  )

const notPublic = outcome("unknown", "Its address isn't on the internet")

function judge(
  status: number,
  body: string,
  expected: number | null,
  latencyMs: number
): Outcome {
  // Only the proxy answered, for want of the App.
  if (webRouteAnswer(status, body) !== "served")
    return outcome("down", `HTTP ${status}, from the proxy`, { status })
  const passes = expected === null ? status < 500 : status === expected
  return passes
    ? outcome("up", null, { latencyMs, status })
    : outcome(
        "down",
        expected === null
          ? `HTTP ${status}`
          : `HTTP ${status} instead of ${expected}`,
        { latencyMs, status }
      )
}

/** What a request that got no answer says about the address. */
export function refused(cause: Error): Outcome {
  const code = "code" in cause ? String(cause.code) : ""
  switch (code) {
    case "ENOTFOUND":
      return outcome("down", "Its domain doesn't resolve")
    case "ECONNREFUSED":
      return outcome("down", "The connection was refused")
    case "ECONNRESET":
    case "EPIPE":
      return outcome("down", "The connection was dropped")
    case "ETIMEDOUT":
      return outcome("down", "The connection timed out")
    case "EHOSTUNREACH":
      return outcome("down", "Its host can't be reached")
    case "CERT_HAS_EXPIRED":
      return outcome("down", "Its certificate has expired")
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return outcome("down", "Its certificate is for another domain")
    case NO_PUBLIC_ADDRESS:
      return notPublic
    // This Relay's own network or resolver, not the App.
    case "EAI_AGAIN":
    case "ENETUNREACH":
    case "ENETDOWN":
      return outcome("unknown", "This Relay couldn't get online")
  }
  return /CERT|SELF_SIGNED|ISSUER|SIGNATURE/u.test(code)
    ? outcome("down", "Its certificate isn't trusted")
    : outcome("down", "It couldn't be reached")
}

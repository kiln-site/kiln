import { Context, Effect } from "effect"

import { AlertChannelError } from "@/alerts/channels/connector"
import type { AlertChannelProblem } from "@/lib/alert-channels"
import {
  sendPublicHttps,
  type PublicHttpsAnswer,
  type PublicHttpsRequest,
} from "@/lib/public-https.server"

/** Hands a request to a channel's service. Tests put their own here. */
export const AlertChannelTransport = Context.Reference<
  (
    request: PublicHttpsRequest,
    signal: AbortSignal
  ) => Promise<PublicHttpsAnswer>
>("kiln/AlertChannelTransport", { defaultValue: () => sendPublicHttps })

/**
 * Sends a channel's service one request. It fails when nothing answered;
 * what an answer means is for the connector.
 */
export const requestChannel = Effect.fnUntraced(function* (
  request: PublicHttpsRequest
) {
  const transport = yield* AlertChannelTransport
  return yield* Effect.tryPromise({
    try: (signal) => transport(request, signal),
    // The cause can quote the address, which is a secret.
    catch: () =>
      AlertChannelError.make({
        message: `Couldn't reach ${request.url.hostname} over the internet.`,
        permanent: false,
        problem: "unreachable",
      }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () =>
        AlertChannelError.make({
          message: `${request.url.hostname} didn't answer within 15 seconds.`,
          permanent: false,
          problem: "silent",
        }),
    })
  )
})

/** What a status that isn't a success says is wrong. */
export function problemOf({ status }: PublicHttpsAnswer): AlertChannelProblem {
  if (status === 429) return "rate-limited"
  if (status === 410) return "deleted"
  return status >= 500 ? "server-error" : "refused"
}

/** What a `Retry-After` header of whole seconds asks for. */
export function retryAfterMs({ headers }: PublicHttpsAnswer) {
  const seconds = Number(headers["retry-after"])
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined
}

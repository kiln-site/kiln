import { challengeHeader, proofHeader } from "@/lib/security-policies"
import type { CustomFetch } from "@tanstack/react-start"

/**
 * Fetches a server function's reply, refusing a server error Hearth didn't
 * send.
 *
 * Hearth's own server errors carry TanStack's headers. What answers in front
 * of Hearth while it is unreachable, as during an update, doesn't, and
 * TanStack hands a JSON body from it to the caller as the function's result:
 * the call resolves without its value.
 */
export const fetchServerFunction: CustomFetch = async (input, init) => {
  let response = await fetch(input, init)
  const challenge = response.headers.get(challengeHeader)
  if (
    response.status === 428 &&
    init?.method === "POST" &&
    (challenge === "password" || challenge === "twoFactor") &&
    typeof window !== "undefined" &&
    !response.redirected &&
    new URL(input instanceof Request ? input.url : input, window.location.href)
      .origin === window.location.origin &&
    new URL(response.url).origin === window.location.origin
  ) {
    const { requestProof } = await import("@/components/policy-challenge")
    const proof = await requestProof(challenge === "twoFactor")
    if (!proof) throw new Error("Verification cancelled.")
    const headers = new Headers(init.headers)
    headers.set(proofHeader, encodeURIComponent(proof))
    response = await fetch(input, { ...init, headers, redirect: "error" })
  }
  if (
    response.status < 500 ||
    response.headers.has("x-tss-serialized") ||
    response.headers.has("x-tss-raw-response")
  ) {
    return response
  }
  throw new Error(`Hearth didn't answer (HTTP ${response.status})`)
}

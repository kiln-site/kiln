import type { CustomFetch } from "@tanstack/react-start"

/**
 * Fetches a server function's reply, refusing a failure Hearth didn't send.
 *
 * Every failed reply Hearth sends carries TanStack's headers, except a
 * not-found, which is a 404. What answers in front of Hearth while it is
 * unreachable, as during an update, doesn't, and TanStack would hand a JSON
 * error, such as Cloudflare's 5xx errors, to the caller as the function's
 * result: the call would resolve without its value.
 */
export const fetchServerFunction: CustomFetch = async (input, init) => {
  const response = await fetch(input, init)
  if (
    response.ok ||
    response.status === 404 ||
    response.headers.has("x-tss-serialized") ||
    response.headers.has("x-tss-raw-response")
  ) {
    return response
  }
  throw new Error(`Hearth didn't answer (HTTP ${response.status})`)
}

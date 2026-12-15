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
  const response = await fetch(input, init)
  if (
    response.status < 500 ||
    response.headers.has("x-tss-serialized") ||
    response.headers.has("x-tss-raw-response")
  ) {
    return response
  }
  throw new Error(`Hearth didn't answer (HTTP ${response.status})`)
}

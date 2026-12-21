// What a browser speaks to a Relay directly, over the WebSockets and
// requests Hearth authorizes: the subprotocols, the largest frame, and what
// each proof signs.

export const relayBrowserProtocol = "kiln-relay-browser.v1" as const
export const relayBrowserConsoleProtocol = "kiln-relay-browser.v2" as const
export const relayBrowserMaxFrameBytes = 256 * 1024

export function relayBrowserProofTranscript(
  input: {
    readonly capabilityId: string
    readonly expiresAt: number
    readonly nonce: string
    readonly relayId: string
    readonly sessionId: string
  },
  protocol:
    | typeof relayBrowserProtocol
    | typeof relayBrowserConsoleProtocol = relayBrowserProtocol
): string {
  return JSON.stringify([
    protocol,
    "proof",
    input.relayId,
    input.sessionId,
    input.nonce,
    input.expiresAt,
    input.capabilityId,
  ])
}

export function relayBrowserRequestProofTranscript(input: {
  readonly capabilityId: string
  readonly expiresAt: number
  readonly instanceId: string
  readonly method: "GET" | "HEAD" | "POST" | "PUT"
  readonly nonce: string
  readonly path: string
  readonly relayId: string
  readonly requestedAt: number
}): string {
  return JSON.stringify([
    relayBrowserProtocol,
    "request-proof",
    input.relayId,
    input.capabilityId,
    input.expiresAt,
    input.method,
    input.instanceId,
    input.path,
    input.nonce,
    input.requestedAt,
  ])
}

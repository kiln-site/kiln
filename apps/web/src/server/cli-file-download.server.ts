import { generateKeyPairSync, randomBytes, sign } from "node:crypto"

import { relayBrowserRequestProofTranscript } from "@workspace/contracts"

import { recoverPromise } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { kilnPublicUrl } from "@/lib/environment"
import { passRelayBrowserRequest } from "@/lib/relay-browser-passthrough.server"
import { prepareFileDownloadCapabilityForUser } from "@/server/relay-capability-service"

// A file downloaded for the CLI: Hearth asks its Relay for it as a
// browser's download does, under a capability issued for the CLI's
// credential and a key made for this one request, and through the same
// pass-through, which reaches any Relay Hearth can and limits what it
// carries. So the person's permission, its revocation and the Relay's
// audit are a browser download's, and the CLI never needs to reach the
// Relay itself.

/** What the Relay answered: the file's bytes, or why not. */
export type CliFileDownload =
  | {
      readonly ok: true
      readonly body: ReadableStream<Uint8Array>
      readonly size: number
    }
  | { readonly ok: false; readonly status: number; readonly message: string }

export async function downloadFileForCli(input: {
  readonly credentialId: string
  readonly path: string
  readonly relayId: string
  readonly rootId: string
  readonly signal: AbortSignal
  readonly user: AuthenticatedUser
}): Promise<CliFileDownload> {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const jwk = keys.publicKey.export({ format: "jwk" })
  if (!jwk.x || !jwk.y) throw new Error("The download key has no coordinates")
  const publicKeyJwk = {
    crv: "P-256" as const,
    kty: "EC" as const,
    x: jwk.x,
    y: jwk.y,
  }
  const issued = await prepareFileDownloadCapabilityForUser({
    credentialId: input.credentialId,
    path: input.path,
    publicKeyJwk,
    relayId: input.relayId,
    rootId: input.rootId,
    user: input.user,
  })
  const payload = JSON.parse(
    Buffer.from(issued.capability.split(".", 1)[0] ?? "", "base64url").toString(
      "utf8"
    )
  ) as { capabilityId: string; expiresAt: number }
  const nonce = randomBytes(32).toString("base64url")
  const requestedAt = Date.now()
  // As WebCrypto signs a browser's: the two coordinates, not DER.
  const proof = sign(
    "sha256",
    Buffer.from(
      relayBrowserRequestProofTranscript({
        capabilityId: payload.capabilityId,
        expiresAt: payload.expiresAt,
        instanceId: input.rootId,
        method: "GET",
        nonce,
        path: input.path,
        relayId: input.relayId,
        requestedAt,
      })
    ),
    { dsaEncoding: "ieee-p1363", key: keys.privateKey }
  ).toString("base64url")
  const url = new URL(
    `/api/relays/${encodeURIComponent(input.relayId)}/browser/files/${encodeURIComponent(input.rootId)}`,
    kilnPublicUrl()
  )
  url.searchParams.set("path", input.path)
  // Failing to reach the Relay at all, as when its connection drops after
  // the capability was issued, is its being away, which a retry may mend.
  const answer = await recoverPromise(
    () =>
      passRelayBrowserRequest(
        input.relayId,
        `files/${input.rootId}`,
        new Request(url, {
          headers: {
            authorization: `Kiln ${issued.capability}`,
            "x-kiln-nonce": nonce,
            "x-kiln-proof": proof,
            "x-kiln-public-key": Buffer.from(
              JSON.stringify(publicKeyJwk)
            ).toString("base64url"),
            "x-kiln-requested-at": String(requestedAt),
          },
          signal: input.signal,
        })
      ),
    () => null
  )
  if (answer === null) {
    return {
      ok: false,
      status: 503,
      message: "Hearth could not reach the Relay.",
    }
  }
  if (answer.ok && answer.body) {
    // The Relay sends a file whole and says how large it is, so a download
    // that breaks off is told from one that ended.
    const length = Number(answer.headers.get("content-length") ?? Number.NaN)
    if (!Number.isSafeInteger(length) || length < 0) {
      await answer.body.cancel()
      return {
        ok: false,
        status: 502,
        message: "The Relay didn't say how large the file is",
      }
    }
    return { ok: true, body: answer.body, size: length }
  }
  // A refusal's body is the Relay's short JSON message.
  const refusal = (await recoverPromise(
    () => answer.json(),
    () => null
  )) as { error?: unknown } | null
  return {
    ok: false,
    status: answer.status,
    message:
      typeof refusal?.error === "string"
        ? refusal.error
        : "The Relay refused the download",
  }
}

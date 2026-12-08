import { generateKeyPairSync, randomBytes, sign } from "node:crypto"

import { relayBrowserRequestProofTranscript } from "@workspace/contracts"
import { z } from "zod"

import { recoverPromise } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { kilnPublicUrl } from "@/lib/environment"
import { passRelayBrowserRequest } from "@/lib/relay-browser-passthrough.server"
import { prepareFileTransferCapabilityForUser } from "@/server/relay-capability-service"

// A file downloaded or uploaded for the CLI: Hearth asks its Relay as a
// browser's transfer does, under a capability issued for the CLI's
// credential and a key made for this one request, and through the same
// pass-through, which reaches any Relay Hearth can and limits what it
// carries. So the person's permission, its revocation and the Relay's
// audit are a browser transfer's, and the CLI never needs to reach the
// Relay itself.

/** Why the Relay didn't take or send a file. */
export interface CliFileRefusal {
  readonly ok: false
  readonly status: number
  readonly message: string
}

/** What the Relay answered: the file's bytes, or why not. */
export type CliFileDownload =
  | {
      readonly ok: true
      readonly body: ReadableStream<Uint8Array>
      readonly size: number
    }
  | CliFileRefusal

/** What the Relay answered: the file it saved, or why not. */
export type CliFileUpload =
  | {
      readonly ok: true
      readonly path: string
      readonly sha256: string
      readonly size: number
    }
  | CliFileRefusal

interface CliFileTransfer {
  readonly credentialId: string
  readonly path: string
  readonly relayId: string
  readonly rootId: string
  readonly signal: AbortSignal
  readonly user: AuthenticatedUser
}

export async function downloadFileForCli(
  input: CliFileTransfer
): Promise<CliFileDownload> {
  const answer = await askRelay(input, "GET", null)
  if (answer === null) return unreachable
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
  return refused(answer, "The Relay refused the download")
}

// What the Relay answers once it has saved an upload.
const uploadedSchema = z.object({
  path: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  size: z.number().int().nonnegative(),
})

/**
 * Streams `body` to the Relay as the file at `path`, which it saves only
 * once all of it has arrived.
 */
export async function uploadFileForCli(
  input: CliFileTransfer & { readonly body: ReadableStream<Uint8Array> }
): Promise<CliFileUpload> {
  const answer = await askRelay(input, "PUT", input.body)
  if (answer === null) return unreachable
  if (answer.ok) {
    const saved = uploadedSchema.safeParse(
      await recoverPromise(
        () => answer.json(),
        () => null
      )
    )
    return saved.success
      ? { ok: true, ...saved.data }
      : {
          ok: false,
          status: 502,
          message: "The Relay answered the upload in a way Hearth can't read",
        }
  }
  return refused(answer, "The Relay refused the upload")
}

// Failing to reach the Relay at all, as when its connection drops after
// the capability was issued, is its being away, which a retry may mend.
const unreachable: CliFileRefusal = {
  ok: false,
  status: 503,
  message: "Hearth could not reach the Relay.",
}

// A refusal's body is the Relay's short JSON message.
async function refused(
  answer: Response,
  fallback: string
): Promise<CliFileRefusal> {
  const refusal = (await recoverPromise(
    () => answer.json(),
    () => null
  )) as { error?: unknown } | null
  return {
    ok: false,
    status: answer.status,
    message: typeof refusal?.error === "string" ? refusal.error : fallback,
  }
}

// One request for one file, signed as a browser signs it, or null when
// the Relay couldn't be reached.
async function askRelay(
  input: CliFileTransfer,
  method: "GET" | "PUT",
  body: ReadableStream<Uint8Array> | null
): Promise<Response | null> {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const jwk = keys.publicKey.export({ format: "jwk" })
  if (!jwk.x || !jwk.y) throw new Error("The transfer key has no coordinates")
  const publicKeyJwk = {
    crv: "P-256" as const,
    kty: "EC" as const,
    x: jwk.x,
    y: jwk.y,
  }
  const issued = await prepareFileTransferCapabilityForUser({
    credentialId: input.credentialId,
    direction: method === "PUT" ? "upload" : "download",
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
        method,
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
  return recoverPromise(
    () =>
      passRelayBrowserRequest(
        input.relayId,
        `files/${input.rootId}`,
        new Request(url, {
          // A stream is sent as it is read.
          ...(body ? { body, duplex: "half" } : {}),
          headers: {
            authorization: `Kiln ${issued.capability}`,
            ...(body ? { "content-type": "application/octet-stream" } : {}),
            "x-kiln-nonce": nonce,
            "x-kiln-proof": proof,
            "x-kiln-public-key": Buffer.from(
              JSON.stringify(publicKeyJwk)
            ).toString("base64url"),
            "x-kiln-requested-at": String(requestedAt),
          },
          method,
          signal: input.signal,
        })
      ),
    () => null
  )
}

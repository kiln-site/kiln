import { defaultRoutes } from "@/lib/relay-routes"
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test"
import { WebSocket } from "ws"

import {
  relayAuthChallengeTranscript,
  relayControlDialPath,
  relayControlProtocol,
} from "@workspace/contracts"
import type { RelayAuthChallenge } from "@workspace/contracts"

vi.mock("@/lib/relay-registry", () => ({
  listPersistedRelays: vi.fn(async () => []),
  loadPersistedRelay: vi.fn(),
  loadPersistedRelayByFingerprint: vi.fn(async () => null),
  loadRelayCredentials: vi.fn(),
}))
vi.mock("@/lib/sftp-authorization", () => ({
  resolveSftpAuthorization: vi.fn(),
}))
vi.mock("@/lib/hearth-audit.server", async () => {
  const { Effect } = await import("effect")
  return {
    reconcilePendingRelayChanges: () => Effect.void,
    recordRelayChangeFinished: () => Effect.void,
    recordRelayChangeStarted: () => Effect.void,
  }
})
vi.mock("@/lib/authorization-delivery", () => ({
  synchronizeRelayIssuerGeneration: vi.fn(async () => 0),
  synchronizeRelayIssuerGenerationMinimum: vi.fn(async () => 0),
  wakeAuthorizationDelivery: vi.fn(),
}))

import { closeRelayConnection } from "@/lib/relay-connection"
import { handleRelayControlUpgrade } from "@/lib/relay-control-dial.server"
import { loadPersistedRelay, loadRelayCredentials } from "@/lib/relay-registry"

const relayId = "relay-control-dial-test"
const relayKeys = generateKeyPairSync("ed25519")
const clientKeys = generateKeyPairSync("ed25519")
const clientId = "hearth-client"

let hearthOrigin = ""

beforeEach(async () => {
  vi.mocked(loadRelayCredentials).mockResolvedValue({
    caCertificatePem: null,
    clientId,
    relayFingerprint: null,
    clientPrivateKeyPem: clientKeys.privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    clientPublicKeyPem: clientKeys.publicKey
      .export({ format: "pem", type: "spki" })
      .toString(),
    relayPublicKeyPem: relayKeys.publicKey
      .export({ format: "pem", type: "spki" })
      .toString(),
    controlDial: "relay",
    controlFallback: false,
    controlRoutes: defaultRoutes("relay"),
    relayName: "Test Relay",
    sendInstallationId: false,
  })
  vi.mocked(loadPersistedRelay).mockResolvedValue({
    controlDial: "relay",
    controlFallback: false,
    controlRoutes: defaultRoutes("relay"),
    hostname: "127.0.0.1",
    id: relayId,
    port: 1,
    useTls: false,
  } as unknown as Awaited<ReturnType<typeof loadPersistedRelay>>)
  // Hearth, as Relays dial it.
  const server = createServer()
  server.on("upgrade", (request, socket, head) => {
    if (!handleRelayControlUpgrade(request, socket, head)) socket.destroy()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  hearthOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  vi.stubEnv("KILN_RELAY_DIAL_URL", hearthOrigin)
  return async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

afterEach(() => {
  closeRelayConnection(relayId)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it("answers only a challenge the Relay itself signed for this connection", async () => {
  // Without the Relay's own key.
  const forged = await dialHearth({
    key: generateKeyPairSync("ed25519").privateKey,
  })
  // Replayed from another connection.
  const replayed = await dialHearth({
    nonce: randomBytes(32).toString("base64url"),
  })
  // Made for another Hearth's client.
  const otherClient = await dialHearth({ clientId: "another-hearth-client" })
  for (const refused of [forged, replayed, otherClient]) {
    // oxlint-disable-next-line react-doctor/async-await-in-loop -- one connection at a time
    expect(await refused.outcome).toBe("closed")
  }

  const genuine = await dialHearth()
  expect(await genuine.outcome).toBe("answered")
})

// A Relay dialing Hearth, as the Relay's dialer does: it answers Hearth's
// hello with a challenge, bound to the nonce unless told otherwise. Hearth
// then either proves itself in turn or hangs up.
async function dialHearth(
  override: {
    readonly clientId?: string
    readonly key?: KeyObject
    readonly nonce?: string
  } = {}
) {
  const socket = new WebSocket(
    `${hearthOrigin.replace("http", "ws")}${relayControlDialPath}`,
    relayControlProtocol
  )
  const [data] = (await once(socket, "message")) as [Buffer]
  const hello = JSON.parse(data.toString()) as { readonly nonce: string }
  const outcome = new Promise<"answered" | "closed">((resolve) => {
    socket.once("close", () => resolve("closed"))
    socket.once("message", () => resolve("answered"))
  })
  const unsigned: Omit<RelayAuthChallenge, "signature"> = {
    dial: {
      clientId: override.clientId ?? clientId,
      hearthNonce: override.nonce ?? hello.nonce,
      hearthOrigin,
    },
    expiresAt: Date.now() + 10_000,
    nonce: randomBytes(32).toString("base64url"),
    relayId,
    sessionId: randomUUID(),
    type: "auth.challenge",
    v: 1,
  }
  socket.send(
    JSON.stringify({
      ...unsigned,
      signature: sign(
        null,
        Buffer.from(relayAuthChallengeTranscript(unsigned)),
        override.key ?? relayKeys.privateKey
      ).toString("base64url"),
    })
  )
  return { outcome }
}

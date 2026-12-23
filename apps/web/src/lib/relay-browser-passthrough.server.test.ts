import { generateKeyPairSync, sign } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test"

vi.mock("@/lib/relay-registry", () => ({
  loadPersistedRelay: vi.fn(),
  loadRelayCredentials: vi.fn(),
}))
vi.mock("@/lib/relay-tunnel.server", () => ({
  openRelayTunnel: vi.fn(),
  relayReachedThroughTunnel: () => false,
}))

import { passRelayBrowserRequest } from "@/lib/relay-browser-passthrough.server"
import { loadPersistedRelay, loadRelayCredentials } from "@/lib/relay-registry"

const relayId = "relay-passthrough-test"
const clientId = "hearth-client"
const hearthKeys = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
})

// The Relay's listener, answering each request with `handle`.
async function relayListener(
  handle: (request: IncomingMessage, response: ServerResponse) => void
) {
  const server = createServer(handle)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => {
    server.closeAllConnections()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  vi.mocked(loadPersistedRelay).mockResolvedValue({
    hostname: "127.0.0.1",
    id: relayId,
    port: (server.address() as AddressInfo).port,
    useTls: false,
  } as Awaited<ReturnType<typeof loadPersistedRelay>>)
}

// A credential as Hearth signs them for the Relay: `<payload>.<signature>`.
function signed(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(
    JSON.stringify({
      audience: relayId,
      expiresAt: Date.now() + 60_000,
      issuer: clientId,
      ...payload,
    })
  ).toString("base64url")
  return `${encoded}.${sign(null, Buffer.from(encoded), hearthKeys.privateKey).toString("base64url")}`
}

// A browser's request for a file root's transfer, with a capability for it.
function fileRequest(instanceId: string): Request {
  return new Request("https://kiln.example/api", {
    headers: { authorization: `Kiln ${signed({ instanceId })}` },
  })
}

beforeEach(() => {
  vi.stubEnv("KILN_URL", "https://kiln.example")
  vi.mocked(loadRelayCredentials).mockResolvedValue({
    caCertificatePem: null,
    clientId,
    clientPublicKeyPem: hearthKeys.publicKey,
  } as Awaited<ReturnType<typeof loadRelayCredentials>>)
  return () => vi.unstubAllEnvs()
})

it("never lets what a Relay sends run as a page under Hearth's origin", async () => {
  await relayListener((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" })
    response.end("<script>fetch('/api/me')</script>")
  })
  const response = await passRelayBrowserRequest(
    relayId,
    "files/root",
    fileRequest("root")
  )
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; sandbox"
  )
  expect(response.headers.get("x-content-type-options")).toBe("nosniff")
})

it("passes only a transfer's own route, its name encoded again", async () => {
  const paths: Array<string | undefined> = []
  await relayListener((request, response) => {
    paths.push(request.url)
    response.end()
  })
  const name = "..\\..\\v1\\trust"
  await passRelayBrowserRequest(relayId, `files/${name}`, fileRequest(name))
  expect(paths).toEqual(["/v1/browser/files/..%5C..%5Cv1%5Ctrust"])
  for (const route of ["files/..", "files/.", "trust", "files/a/b"]) {
    const response = await passRelayBrowserRequest(
      relayId,
      route,
      fileRequest(route)
    )
    expect(response.status).toBe(404)
  }
  expect(paths).toHaveLength(1)
})

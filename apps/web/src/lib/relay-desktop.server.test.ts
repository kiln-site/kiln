import { createHash } from "node:crypto"
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"
import { connect, type AddressInfo } from "node:net"
import type { Duplex } from "node:stream"

import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test"

vi.mock("@/lib/access-control", () => ({ requireRelayPermission: vi.fn() }))
vi.mock("@/lib/auth-session", () => ({
  getAuthenticatedRealtimeIdentityFromHeaders: vi.fn(),
}))
vi.mock("@/lib/relay-connection", () => ({ relayRpc: vi.fn(async () => ({})) }))
vi.mock("@/lib/relay-control-endpoint", () => ({
  relayControlEndpoint: (relay: unknown) => relay,
}))
vi.mock("@/lib/relay-registry", () => ({
  loadPersistedRelay: vi.fn(async () => null),
  loadRelayCredentials: vi.fn(async () => ({ caCertificatePem: null })),
}))
vi.mock("@/lib/relay-tunnel.server", () => ({
  openRelayTunnel: vi.fn(),
  relayReachedThroughTunnel: () => false,
}))

import { requireRelayPermission } from "@/lib/access-control"
import {
  getAuthenticatedRealtimeIdentityFromHeaders,
  type AuthenticatedUser,
} from "@/lib/auth-session"
import { kilnPublicUrl } from "@/lib/environment"
import {
  closeDesktopSession,
  handleDesktopUpgrade,
  openDesktopSession,
} from "@/lib/relay-desktop.server"
import type { PersistedRelay } from "@/lib/relay-registry"

const ticket = "t".repeat(43)
const user = {
  email: "ada@example.com",
  emailVerified: true,
  emailVerifiedAt: new Date(0).toISOString(),
  id: "user-1",
  status: "enabled",
} as AuthenticatedUser
const signedIn = { sessionId: "login-1", user }
const origin = kilnPublicUrl().origin

const servers: Array<Server> = []
const keys: Array<string> = []
let relayHeaders: Array<IncomingHttpHeaders>
let hearthPort: number
let relay: PersistedRelay
let relaySockets: Array<Duplex>

const accept = (headers: IncomingHttpHeaders) =>
  createHash("sha1")
    .update(
      `${headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
    )
    .digest("base64")

const listen = (server: Server) =>
  new Promise<number>((resolve) => {
    servers.push(server)
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port)
    )
  })

beforeEach(async () => {
  vi.mocked(getAuthenticatedRealtimeIdentityFromHeaders).mockReset()
  vi.mocked(getAuthenticatedRealtimeIdentityFromHeaders).mockResolvedValue(
    signedIn as never
  )
  vi.mocked(requireRelayPermission).mockReset()
  vi.mocked(requireRelayPermission).mockResolvedValue(undefined)
  relayHeaders = []
  const fakeRelay = createServer()
  relaySockets = []
  fakeRelay.on("upgrade", (request, socket) => {
    relayHeaders.push(request.headers)
    relaySockets.push(socket)
    socket.on("error", () => undefined)
    socket.on("end", () => socket.destroy())
    socket.resume()
    socket.end(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept(request.headers)}`,
        "Set-Cookie: better-auth.session_token=attacker; Path=/",
        "",
        "",
      ].join("\r\n")
    )
  })
  relay = {
    hostname: "127.0.0.1",
    id: "relay-1",
    port: await listen(fakeRelay),
    useTls: false,
  } as PersistedRelay
  const hearth = createServer()
  hearth.on("upgrade", (request, socket, head) => {
    if (!handleDesktopUpgrade(request, socket, head)) socket.destroy()
  })
  hearthPort = await listen(hearth)
})

afterEach(async () => {
  for (const key of keys.splice(0)) closeDesktopSession(key, user.id)
  for (const socket of relaySockets) socket.destroy()
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections()
          server.close(resolve)
        })
    )
  )
})

const open = () => {
  const key = openDesktopSession({
    authSessionId: signedIn.sessionId,
    relay,
    ticket,
    user,
  })
  keys.push(key)
  return key
}

// What Hearth answers a browser's handshake with.
const handshake = (input: { origin?: string; session: string }) =>
  new Promise<string>((resolve) => {
    const path = `/desktop-client/ws?relay=${relay.id}&session=${input.session}`
    const socket = connect(hearthPort, "127.0.0.1", () =>
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          "Host: hearth",
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Cookie: session=secret",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          ...(input.origin === undefined ? [] : [`Origin: ${input.origin}`]),
          "",
          "",
        ].join("\r\n")
      )
    )
    let answer = ""
    socket.on("data", (data) => {
      answer += data.toString()
    })
    socket.on("error", () => resolve(answer))
    socket.on("close", () => resolve(answer))
  })

it("shows the Relay no cookie, and the browser none of the Relay's headers", async () => {
  const answer = await handshake({ origin, session: open() })
  expect(answer).toContain("HTTP/1.1 101")
  expect(answer.toLowerCase()).not.toContain("set-cookie")
  expect(relayHeaders).toHaveLength(1)
  expect(relayHeaders[0]?.cookie).toBeUndefined()
})

it("refuses another site's page, or none, even with a live session", async () => {
  const session = open()
  expect(
    await handshake({ origin: "https://evil.example", session })
  ).toContain("HTTP/1.1 403")
  expect(await handshake({ session })).toContain("HTTP/1.1 403")
  expect(relayHeaders).toEqual([])
})

it("refuses a key without the sign-in that opened it, or once the permission is gone", async () => {
  const session = open()
  const identity = vi.mocked(getAuthenticatedRealtimeIdentityFromHeaders)
  identity.mockResolvedValueOnce(null)
  expect(await handshake({ origin, session })).toContain("HTTP/1.1 403")
  identity.mockResolvedValueOnce({ ...signedIn, sessionId: "login-2" } as never)
  expect(await handshake({ origin, session })).toContain("HTTP/1.1 403")
  identity.mockResolvedValueOnce({
    sessionId: "login-1",
    user: { ...user, id: "user-2" },
  } as never)
  expect(await handshake({ origin, session })).toContain("HTTP/1.1 403")
  vi.mocked(requireRelayPermission).mockRejectedValueOnce(new Error("denied"))
  expect(await handshake({ origin, session })).toContain("HTTP/1.1 403")
  expect(relayHeaders).toEqual([])
})

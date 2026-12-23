import { createHash, generateKeyPairSync, sign } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { createServer } from "node:http"
import { Effect } from "effect"
import { afterEach, describe, expect, it } from "vite-plus/test"
import { WebSocket } from "ws"

import {
  relayBrowserConsoleProtocol,
  relayBrowserProofTranscript,
  type RelayBrowserAuthorizationRevision,
  type RelayBrowserCapability,
} from "@workspace/contracts"

import { attachBrowserSocket } from "./browser-socket.js"
import type { RelayStateStore } from "./effect/state.js"
import type { RelayIdentity } from "./effect/identity.js"
import type { DockerDriver } from "./docker.js"
import type { FilesystemDriver } from "./files.js"
import { OperationLanes } from "./operation-lanes.js"

const origin = "https://hearth.test"
const relayId = "0123456789ab"
const openResources: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.allSettled(openResources.splice(0).map((close) => close()))
})

describe("relay browser socket integration", () => {
  it("rejects a capability that the paired Hearth did not sign", async () => {
    const relay = await startRelay()
    const forger = generateKeyPairSync("ed25519")
    const result = await attemptAuthentication(relay, databaseCapability, {
      issuerPrivateKey: forger.privateKey,
    })

    expect(result.ready).toBe(false)
    expect(result.closed.code).toBe(4401)
  })

  it("rejects a proof that the capability's browser key did not sign", async () => {
    const relay = await startRelay()
    const otherBrowser = generateKeyPairSync("ec", { namedCurve: "P-256" })
    const result = await attemptAuthentication(relay, databaseCapability, {
      proofPrivateKey: otherBrowser.privateKey,
    })

    expect(result.ready).toBe(false)
    expect(result.closed.code).toBe(4401)
  })

  // A server and a database can share an ID.
  it("gives a capability for a database none of a server's actions", async () => {
    const relay = await startRelay()
    const result = await attemptAuthentication(relay, {
      ...databaseCapability,
      actions: ["instance.logs.read", "instance.console.read"],
    })

    expect(result.ready).toBe(false)
    expect(result.closed.code).toBe(4401)
  })

  it("refuses database consoles to a Hearth the Relay doesn't let read them", async () => {
    const relay = await startRelay({ actions: ["instance.console.read"] })
    const result = await attemptAuthentication(relay, databaseCapability)

    expect(result.ready).toBe(false)
    expect(result.closed.code).toBe(4401)
  })

  it("ends a session once the person's access is revised", async () => {
    const relay = await startRelay()
    const messages = await authenticate(relay, databaseCapability)
    const closed = messages.closed()

    relay.revise({
      minimumRevision: 2,
      scope: { kind: "login_session", loginSessionId: "login-session-test" },
      subject: "user-test",
    })

    await expect(closed).resolves.toMatchObject({ code: 4403 })
  })
})

interface TestRelay {
  readonly browser: {
    readonly jwk: { crv: "P-256"; kty: "EC"; x: string; y: string }
    readonly keyThumbprint: string
    readonly privateKey: KeyObject
  }
  readonly connect: () => WebSocket
  readonly issuerPrivateKey: KeyObject
  readonly revise: (revision: RelayBrowserAuthorizationRevision) => void
}

async function startRelay(
  clientGrant: { actions?: Array<string> } = {}
): Promise<TestRelay> {
  const issuerKeys = generateKeyPairSync("ed25519")
  const browserKeys = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const publicKeyJwk = browserKeys.publicKey.export({ format: "jwk" })
  if (
    publicKeyJwk.kty !== "EC" ||
    publicKeyJwk.crv !== "P-256" ||
    !publicKeyJwk.x ||
    !publicKeyJwk.y
  ) {
    throw new Error("Expected a P-256 browser key")
  }
  const browserJwk = {
    crv: "P-256" as const,
    kty: "EC" as const,
    x: publicKeyJwk.x,
    y: publicKeyJwk.y,
  }
  const keyThumbprint = createHash("sha256")
    .update(JSON.stringify(browserJwk))
    .digest("base64url")
  const client = {
    actions: clientGrant.actions ?? [
      "instance.console.read",
      "instance.logs.read",
    ],
    createdAt: Date.now(),
    id: "hearth-test",
    invitationId: "invitation-test",
    lastAddress: null,
    lastSeenAt: null,
    name: "Hearth Test",
    origins: [origin],
    publicKey: issuerKeys.publicKey
      .export({
        format: "pem",
        type: "spki",
      })
      .toString(),
    role: "custom" as const,
    sourceCidrs: [],
  }
  const state = {
    browserAuthority: () =>
      Effect.succeed({ issuerGeneration: 1, minimumRevision: 0 }),
    findClientById: (id: string) =>
      Effect.succeed(id === client.id ? client : null),
    listClients: () => Effect.succeed([client]),
  } as unknown as RelayStateStore["Service"]
  const server = createServer()
  const attached = attachBrowserSocket({
    config: {
      browserLimits: {
        fileReplayEntries: 100,
        outboxBytes: 2 * 1024 * 1024,
        outboxMessages: 256,
        pendingFileAuthentications: 16,
        pendingHandshakes: 16,
        pendingHandshakesPerIp: 16,
        sessions: 16,
        sessionsPerInstance: 16,
        sessionsPerUser: 16,
        sessionsPerUserInstance: 16,
        sublimitsEnforced: true,
      },
      proxyMode: "none",
    },
    consoleSources: () => {
      throw new Error("No test opens a console")
    },
    docker: {} as DockerDriver,
    filesystem: {} as FilesystemDriver,
    identity: { id: relayId } as RelayIdentity,
    lanes: new OperationLanes(),
    onConsoleStop: () => undefined,
    runEffect: (effect) => Effect.runPromise(effect),
    server,
    state,
    subscribeSnapshots: () => () => undefined,
    workloadUsage: () => ({ history: [], resources: null, services: [] }),
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  openResources.push(async () => {
    server.closeAllConnections()
    await attached.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Expected an IP server address")
  }
  return {
    browser: {
      jwk: browserJwk,
      keyThumbprint,
      privateKey: browserKeys.privateKey,
    },
    connect: () => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${address.port}/v1/browser`,
        relayBrowserConsoleProtocol,
        { origin }
      )
      openResources.push(async () => {
        if (socket.readyState === WebSocket.OPEN) socket.terminate()
      })
      return socket
    },
    issuerPrivateKey: issuerKeys.privateKey,
    revise: (revision) =>
      attached.reviseAuthorization(client.id, [revision], 1),
  }
}

// Sends a browser's auth for `overrides`, signed as the Relay expects but
// for the keys given.
async function sendAuth(
  relay: TestRelay,
  overrides: Partial<RelayBrowserCapability>,
  keys: { issuerPrivateKey?: KeyObject; proofPrivateKey?: KeyObject } = {}
) {
  const socket = relay.connect()
  const messages = messageCollector(socket)
  const challenge = await messages.next("auth.challenge")
  const authCapability = {
    ...capability(relay.browser.keyThumbprint),
    ...overrides,
  }
  socket.send(
    JSON.stringify({
      capability: encodeCapability(
        authCapability,
        keys.issuerPrivateKey ?? relay.issuerPrivateKey
      ),
      publicKeyJwk: relay.browser.jwk,
      signature: browserProof(
        keys.proofPrivateKey ?? relay.browser.privateKey,
        challenge,
        authCapability.capabilityId
      ),
      type: "auth",
      v: 1,
    })
  )
  return messages
}

async function authenticate(
  relay: TestRelay,
  overrides: Partial<RelayBrowserCapability>
) {
  const messages = await sendAuth(relay, overrides)
  await messages.next("auth.ready")
  return messages
}

// The auth's close, and whether the Relay took it before that.
async function attemptAuthentication(
  relay: TestRelay,
  overrides: Partial<RelayBrowserCapability>,
  keys?: Parameters<typeof sendAuth>[2]
) {
  const messages = await sendAuth(relay, overrides, keys)
  const closed = await messages.closed()
  return { closed, ready: messages.received("auth.ready") }
}

const databaseCapability = {
  actions: ["instance.logs.read"],
  instanceId: "resource-test",
  resourceKind: "database",
} satisfies Partial<RelayBrowserCapability>

function capability(keyThumbprint: string): RelayBrowserCapability {
  const issuedAt = Date.now()
  return {
    actions: ["instance.console.read"],
    audience: relayId,
    authorizationRevision: 1,
    capabilityId: "capability-1",
    expiresAt: issuedAt + 30_000,
    instanceId: "instance-test",
    issuedAt,
    issuer: "hearth-test",
    issuerGeneration: 1,
    keyThumbprint,
    loginSessionId: "login-session-test",
    operation: "console",
    origin,
    path: null,
    subject: "user-test",
    version: 2,
  }
}

function encodeCapability(
  capability: RelayBrowserCapability,
  privateKey: KeyObject
): string {
  const encoded = Buffer.from(JSON.stringify(capability)).toString("base64url")
  return `${encoded}.${sign(null, Buffer.from(encoded), privateKey).toString("base64url")}`
}

function browserProof(
  privateKey: KeyObject,
  challenge: Record<string, unknown>,
  capabilityId: string
): string {
  const transcript = relayBrowserProofTranscript(
    {
      capabilityId,
      expiresAt: numberField(challenge, "expiresAt"),
      nonce: stringField(challenge, "nonce"),
      relayId: stringField(challenge, "relayId"),
      sessionId: stringField(challenge, "sessionId"),
    },
    relayBrowserConsoleProtocol
  )
  return sign("sha256", Buffer.from(transcript), {
    dsaEncoding: "ieee-p1363",
    key: privateKey,
  }).toString("base64url")
}

function messageCollector(socket: WebSocket) {
  const received: Array<Record<string, unknown>> = []
  const waiters = new Map<string, (value: Record<string, unknown>) => void>()
  const closed = new Promise<{ code: number }>((resolve) =>
    socket.once("close", (code) => resolve({ code }))
  )
  socket.on("message", (data) => {
    const value = JSON.parse(data.toString()) as Record<string, unknown>
    received.push(value)
    waiters.get(String(value.type))?.(value)
  })
  const first = (type: string) => received.find((value) => value.type === type)
  return {
    closed: () => closed,
    next: async (type: string) =>
      first(type) ??
      new Promise<Record<string, unknown>>((resolve) =>
        waiters.set(type, resolve)
      ),
    received: (type: string) => first(type) !== undefined,
  }
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key]
  if (typeof field !== "string") throw new Error(`Expected ${key}`)
  return field
}

function numberField(value: Record<string, unknown>, key: string): number {
  const field = value[key]
  if (typeof field !== "number") throw new Error(`Expected ${key}`)
  return field
}

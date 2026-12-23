import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ManagedRuntime, type Effect } from "effect"
import { WebSocket } from "ws"
import { describe, expect, it, onTestFinished } from "vite-plus/test"

import {
  relayAuthResponseTranscript,
  relayControlProtocol,
  relaySnapshotDeltaFeature,
} from "@workspace/contracts"
import type {
  RelayAuthChallenge,
  RelayControlOperation,
  RelayControlServerMessage,
} from "@workspace/contracts"

import { attachControlSocket } from "./control-socket.js"
import type { ControlSocketOptions } from "./control-socket.js"
import { fingerprint } from "./effect/identity.js"
import { makeRelayStateLayer, RelayStateStore } from "./effect/state.js"
import type { RelayClientRole } from "./effect/state.js"
import type { RelayAction } from "./permissions.js"
import { OperationLanes } from "./operation-lanes.js"
import { controlRequestLocks } from "./operation-plans.js"

describe("Relay control socket", () => {
  it("rejects an identity proof signed by a different key", async () => {
    const relay = await startRelay()
    const hearth = await relay.pair()
    const { inbox, socket } = await relay.open()
    const closed = once(socket, "close")

    const challenge = (await inbox.next()) as RelayAuthChallenge
    socket.send(
      JSON.stringify(
        authResponse(challenge, {
          ...hearth,
          privateKey: hearthKeys().private,
        })
      )
    )

    const [code] = await closed
    expect(code).toBe(4401)
  })

  // What covers every game server and App stops short of the node they run on.
  it("keeps the host's shell and files from a client given only its instances'", async () => {
    const relay = await startRelay()
    const { inbox, socket } = await relay.connect(
      await relay.pair({
        role: "custom",
        actions: [
          "instance.terminal",
          "instance.files.read",
          "instance.files.write",
        ],
      })
    )
    const answer = async (
      operation: RelayControlOperation,
      payload: unknown
    ) => {
      const id = sendRequest(socket, operation, payload)
      const reply = await inbox.next()
      expect(reply).toMatchObject({ replyTo: id })
      return reply
    }
    const id = "0123456789ab"
    const host = { instanceId: `relay:${id}`, path: "etc/os-release" }

    expect(
      await answer("terminal.attach", { target: { kind: "instance", id } })
    ).toMatchObject({ type: "response" })
    for (const refused of [
      await answer("terminal.attach", { target: { kind: "relay" } }),
      await answer("instance.files.read", host),
      await answer("instance.files.write", { ...host, content: "changed" }),
    ]) {
      expect(refused).toMatchObject({ code: "forbidden", type: "error" })
    }
  })

  it("keeps no reply in its journal, which may hold a secret", async () => {
    const relay = await startRelay({
      execute: async () => ({ token: "kiln_pair_secret_token" }),
    })
    const { inbox, socket } = await relay.connect(await relay.pair())
    sendRequest(socket, "relay.pairing.create", {}, randomUUID())
    expect(await inbox.next()).toMatchObject({
      payload: { token: "kiln_pair_secret_token" },
    })
    const database = new DatabaseSync(relay.databaseFile)
    try {
      const rows = database.prepare("SELECT * FROM relay_operations").all()
      expect(rows).toHaveLength(1)
      expect(JSON.stringify(rows)).not.toContain("kiln_pair_secret_token")
    } finally {
      database.close()
    }
  })

  it("closes a session on its next request once the client is revoked in state", async () => {
    const relay = await startRelay()
    const hearth = await relay.pair()
    const { socket } = await relay.connect(hearth)
    const closed = once(socket, "close")

    await relay.run(relay.state.revokeClient(hearth.id, Date.now()))
    sendRequest(socket, "relay.snapshot", {})

    const [code] = await closed
    expect(code).toBe(4403)
  })
})

interface TestHearth {
  readonly id: string
  readonly privateKey: string
}

async function startRelay(
  options: {
    readonly execute?: ControlSocketOptions["execute"]
  } = {}
) {
  const directory = mkdtempSync(join(tmpdir(), "kiln-relay-control-"))
  const runtime = ManagedRuntime.make(
    makeRelayStateLayer(join(directory, "relay.sqlite"))
  )
  const state = await runtime.runPromise(RelayStateStore)
  const journalId = await runtime.runPromise(state.operationJournalId())
  const relayKeys = hearthKeys()
  const sockets = new Set<WebSocket>()
  const server = createServer()
  const control = attachControlSocket({
    execute: options.execute ?? (async () => ({ ok: true })),
    lanes: new OperationLanes(),
    requestLocks: (request) =>
      controlRequestLocks(
        request.operation,
        request.payload as Record<string, unknown>,
        (reference) => reference,
        () => []
      ),
    identity: {
      fingerprint: fingerprint(relayKeys.public),
      id: "0123456789ab",
      name: "Test Relay",
      privateKeyPem: relayKeys.private,
      publicKeyPem: relayKeys.public,
    },
    initialSnapshot: async () => ({ instances: [], node: {} }),
    journalId,
    runEffect: (effect) => runtime.runPromise(effect),
    server,
    state,
    subscribeSnapshots: () => () => undefined,
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing port")

  onTestFinished(async () => {
    for (const socket of sockets) socket.terminate()
    await control.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await runtime.dispose()
    rmSync(directory, { force: true, recursive: true })
  })

  const open = async () => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${address.port}/v1/socket`,
      relayControlProtocol
    )
    sockets.add(socket)
    return { inbox: messageInbox(socket), socket }
  }

  return {
    connect: async (hearth: TestHearth) => {
      const connection = await open()
      const challenge = (await connection.inbox.next()) as RelayAuthChallenge
      connection.socket.send(JSON.stringify(authResponse(challenge, hearth)))
      expect((await connection.inbox.next()).type).toBe("auth.ready")
      expect((await connection.inbox.next()).type).toBe("event")
      return connection
    },
    databaseFile: join(directory, "relay.sqlite"),
    open,
    pair: async (
      grant: {
        readonly actions?: ReadonlyArray<RelayAction>
        readonly role?: RelayClientRole
      } = {}
    ): Promise<TestHearth> => {
      const keys = hearthKeys()
      const id = fingerprint(keys.public)
      const invitationId = randomBytes(8).toString("hex")
      const now = Date.now()
      const role = grant.role ?? "full_access"
      const actions = grant.actions ?? ["*"]
      await runtime.runPromise(
        state.createInvitation({
          actions,
          createdAt: now,
          expiresAt: now + 60_000,
          id: invitationId,
          role,
          tokenHash: invitationId,
        })
      )
      await runtime.runPromise(
        state.pairClient({
          actions,
          id,
          invitationId,
          name: "Test Hearth",
          origins: ["https://hearth.test"],
          pairedAt: now,
          publicKey: keys.public,
          role,
          sourceCidrs: [],
        })
      )
      return { id, privateKey: keys.private }
    },
    run: <A, E>(effect: Effect.Effect<A, E, RelayStateStore>) =>
      runtime.runPromise(effect),
    state,
  }
}

function hearthKeys() {
  const keys = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  })
  return { private: keys.privateKey, public: keys.publicKey }
}

function authResponse(challenge: RelayAuthChallenge, hearth: TestHearth) {
  return {
    clientId: hearth.id,
    features: [relaySnapshotDeltaFeature],
    signature: sign(
      null,
      Buffer.from(relayAuthResponseTranscript(challenge, hearth.id)),
      hearth.privateKey
    ).toString("base64url"),
    type: "auth.response",
    v: 1,
  }
}

function sendRequest(
  socket: WebSocket,
  operation: RelayControlOperation,
  payload: unknown,
  operationId?: string
): string {
  const id = randomBytes(12).toString("hex")
  socket.send(
    JSON.stringify({
      deadline: Date.now() + 15_000,
      id,
      operation,
      operationId,
      payload,
      type: "request",
      v: 1,
    })
  )
  return id
}

function messageInbox(socket: WebSocket) {
  const messages: Array<RelayControlServerMessage> = []
  const waiters: Array<(message: RelayControlServerMessage) => void> = []
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString()) as RelayControlServerMessage
    const waiter = waiters.shift()
    if (waiter) waiter(message)
    else messages.push(message)
  })
  return {
    next: async () =>
      messages.shift() ??
      new Promise<RelayControlServerMessage>((resolve) =>
        waiters.push(resolve)
      ),
  }
}

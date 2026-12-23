import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto"
import type { KeyObject } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest } from "node:http"
import type { IncomingMessage, Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { Effect, ManagedRuntime } from "effect"
import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import {
  databaseFileRootId,
  newInstanceId,
  relayBrowserRequestProofTranscript,
  type RelayBrowserCapability,
  type RelayPeerTransferGrant,
} from "@workspace/contracts"

import { attachBrowserSocket } from "../browser-socket.js"
import type { BrowserSocketServer } from "../browser-socket.js"
import type { ConsoleSources } from "../console-sources.js"
import type { DockerDriver } from "../docker.js"
import { fingerprint, type RelayIdentity } from "../effect/identity.js"
import { makeRelayStateLayer, RelayStateStore } from "../effect/state.js"
import { FilesystemDriver } from "../files.js"
import { OperationLanes } from "../operation-lanes.js"
import { testInstance, testRelayConfig } from "../test/fixtures.js"
import { backupLinks } from "./backup-links.js"
import { TransferGate } from "./gate.js"
import { fetchArtifactRange } from "./peer/client.js"
import { peerTransferRoute } from "./peer/route.js"
import type { TransferSources } from "./peer/sources.js"

const origin = "https://hearth.test"
const relayId = "0123456789ab"
const issuer = "hearth-transfer-test"
const instanceId = "instance-1"
const backupId = "6f1e2a4c-7b39-4d2e-9a51-3c8b0f7d2e10"
const otherBackupId = "0b7d9c1e-2f4a-4e6b-8c3d-5a1f9e2b7c40"
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()))
})

// Reading or writing a file directly takes a Linux Relay host, which checks
// through /proc that what it opened is inside the root. On any other host the
// Relay refuses, so only what is refused before the file is opened runs there.
const itOnLinux = it.runIf(process.platform === "linux")

describe("browser file transfers", () => {
  it("refuses a capability for a different file or a different action", async () => {
    const relay = await startRelay()
    const other = await relay.signedRequest({
      capabilityPath: "server.properties",
      method: "HEAD",
      path: "world/level.dat",
    })
    const upload = await relay.signedRequest({
      method: "PUT",
      path: "plugins/evil.jar",
    })

    expect((await send(relay.port, other)).status).toBe(401)
    expect(
      (await send(relay.port, { ...upload, body: "payload" })).status
    ).toBe(401)
  })

  it("refuses a proof sent a second time", async () => {
    // The server isn't found, so the first request ends after it
    // authenticates; the repeat never authenticates.
    const relay = await startRelay({ instanceExists: false })
    const request = await relay.signedRequest({ method: "HEAD", path: "a" })

    expect((await send(relay.port, request)).status).toBe(404)
    expect((await send(relay.port, request)).status).toBe(401)
  })
})

describe("backup download links", () => {
  it("serves a backup to its own link and no other", async () => {
    const relay = await startRelay()
    await mkdir(join(relay.dataDirectory, "backups"), { recursive: true })
    await writeFile(
      join(relay.dataDirectory, "backups", `${backupId}.zip`),
      "archive"
    )

    const own = await send(relay.port, {
      method: "GET",
      path: `/v1/browser/backups/${backupId}?token=${relay.backupToken(backupId)}`,
    })
    const other = await send(relay.port, {
      method: "GET",
      path: `/v1/browser/backups/${otherBackupId}?token=${relay.backupToken(backupId)}`,
    })

    expect(own.status).toBe(200)
    expect(other.status).toBe(401)
  })
})

describe("file preview links", () => {
  const previewPath = (token: string, path = "clips/intro.mp4") =>
    `/v1/browser/previews/${instanceId}?path=${encodeURIComponent(path)}&token=${encodeURIComponent(token)}`

  async function relayWithClip() {
    const relay = await startRelay()
    await mkdir(join(relay.instanceRoot, "clips"), { recursive: true })
    await writeFile(join(relay.instanceRoot, "clips/intro.mp4"), "clip")
    await writeFile(join(relay.instanceRoot, "clips/page.html"), "<script>")
    return relay
  }

  it("refuses a link for a different file, and one that needs a proof", async () => {
    const relay = await relayWithClip()

    for (const token of [
      relay.previewToken({ path: "clips/other.mp4" }),
      relay.previewToken({ operation: "file" }),
    ]) {
      const response = await send(relay.port, {
        method: "GET",
        path: previewPath(token),
      })
      expect(response.status).toBe(401)
    }
  })

  it("never serves a page or script inline", async () => {
    const relay = await relayWithClip()

    const response = await send(relay.port, {
      method: "GET",
      path: previewPath(
        relay.previewToken({ path: "clips/page.html" }),
        "clips/page.html"
      ),
    })

    expect(response.status).toBe(415)
    expect(response.body.toString()).not.toContain("<script>")
  })

  itOnLinux("stops working once the person's access changes", async () => {
    const relay = await relayWithClip()
    const token = relay.previewToken()
    expect(
      (await send(relay.port, { method: "HEAD", path: previewPath(token) }))
        .status
    ).toBe(200)

    await relay.reviseAccess()

    expect(
      (await send(relay.port, { method: "GET", path: previewPath(token) }))
        .status
    ).toBe(401)
  })
})

describe("transfers to another Relay", () => {
  it("serves only the Relay its grant names, and only for a Hearth that may take it", async () => {
    const relay = await startRelay()
    const named = peerIdentity()
    const grant = relay.peerGrant(named)

    expect(await fetchArtifact(relay.port, grant, named)).toEqual({
      content: artifact.toString(),
      status: 200,
    })
    expect(
      await fetchArtifact(relay.port, grant, peerIdentity())
    ).toMatchObject({ status: 401 })

    // Making a backup of a database isn't taking one away.
    const limited = await startRelay({ issuerActions: ["backup.create"] })
    expect(
      await fetchArtifact(limited.port, limited.peerGrant(named), named)
    ).toMatchObject({ status: 401 })
  })
})

// A database's dump, packed for another Relay.
const artifact = Buffer.from("CREATE TABLE players (name text);")
const transferId = "transfer-peer-1"

function fetchArtifact(port: number, grant: string, identity: RelayIdentity) {
  return Effect.runPromise(
    fetchArtifactRange({
      audience: relayId,
      endpoint: { caCertificatePem: null, url: `http://127.0.0.1:${port}` },
      grant,
      identity,
      offset: 0,
      transferId,
    }).pipe(
      Effect.flatMap(({ body }) => Effect.promise(() => text(body))),
      Effect.match({
        onFailure: (error) => ({ content: null, status: error.status }),
        onSuccess: (content) => ({ content, status: 200 }),
      }),
      Effect.scoped
    )
  )
}

function peerIdentity(): RelayIdentity {
  const keys = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  })
  return {
    fingerprint: fingerprint(keys.publicKey),
    id: newInstanceId(),
    name: "Relay",
    privateKeyPem: keys.privateKey,
    publicKeyPem: keys.publicKey,
  }
}

async function startRelay(
  options: {
    instanceExists?: boolean
    /** What the Hearth that signs may do; all, unless named. */
    issuerActions?: Array<string>
  } = {}
) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "kiln-transfers-"))
  const instanceRoot = join(dataDirectory, "instances", instanceId)
  await mkdir(instanceRoot, { recursive: true })
  const runtime = ManagedRuntime.make(
    makeRelayStateLayer(join(dataDirectory, "relay.sqlite"))
  )
  const state = await runtime.runPromise(
    Effect.gen(function* () {
      return yield* RelayStateStore
    })
  )
  const issuerKeys = generateKeyPairSync("ed25519")
  const actions = options.issuerActions ?? ["*"]
  const role = options.issuerActions ? "custom" : "full_access"
  const now = Date.now()
  await runtime.runPromise(
    Effect.gen(function* () {
      yield* state.createInvitation({
        actions,
        createdAt: now,
        expiresAt: now + 60_000,
        id: "invitation-1",
        role,
        tokenHash: "hash-1",
      })
      yield* state.pairClient({
        actions,
        id: issuer,
        invitationId: "invitation-1",
        name: "Hearth",
        origins: [origin],
        pairedAt: now,
        publicKey: issuerKeys.publicKey
          .export({ format: "pem", type: "spki" })
          .toString(),
        role,
        sourceCidrs: [],
      })
    })
  )
  const config = testRelayConfig(dataDirectory)
  const identity = { id: relayId } as RelayIdentity
  const gate = new TransferGate()
  const backups = backupLinks({ config, gate, identity, state })
  const artifactPath = join(dataDirectory, "artifact")
  await writeFile(artifactPath, artifact)
  const packed = {
    path: artifactPath,
    sha256: createHash("sha256").update(artifact).digest("hex"),
    size: artifact.byteLength,
  }
  const peers = peerTransferRoute({
    gate,
    identity,
    sources: {
      artifact: () => packed,
      artifactRecord: () => ({ rootId: databaseFileRootId("d".repeat(12)) }),
    } as unknown as TransferSources,
    state,
  })
  let browser: BrowserSocketServer | null = null
  const server: Server = createServer((request, response) => {
    void (async () => {
      if (await peers.handleRequest(request, response)) return
      if (await backups.handleRequest(request, response)) return
      if (await browser?.handleRequest(request, response)) return
      response.writeHead(404).end()
    })()
  })
  browser = attachBrowserSocket({
    config: {
      browserLimits: {
        ...config.browserLimits,
        fileReplayEntries: 100,
        pendingFileAuthentications: 16,
      },
      proxyMode: "none",
    },
    consoleSources: {} as ConsoleSources,
    docker: {
      findInstance: (id: string) =>
        Promise.resolve(
          options.instanceExists !== false && id === instanceId
            ? testInstance({ id, directory: instanceId })
            : null
        ),
    } as unknown as DockerDriver,
    filesystem: new FilesystemDriver(config),
    gate,
    identity,
    lanes: new OperationLanes(),
    onConsoleStop: () => undefined,
    runEffect: (effect) => Effect.runPromise(effect),
    server,
    state,
    subscribeSnapshots: () => () => undefined,
    workloadUsage: () => ({ history: [], resources: null, services: [] }),
  })
  const attached = browser
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanups.push(async () => {
    // Transfers still recording their audit hold their slot until they do.
    await vi.waitFor(() => expect(gate.active()).toBe(0))
    server.closeAllConnections()
    await attached.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await runtime.dispose()
    await rm(dataDirectory, { force: true, recursive: true })
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No address")
  const authority = await runtime.runPromise(
    state.browserAuthority({
      instanceId,
      issuer,
      loginSessionId: "login-1",
      subject: "user-1",
    })
  )

  // What Hearth lets that person do to one file, as it signs it.
  const capability = (
    input: Pick<
      RelayBrowserCapability,
      "actions" | "keyThumbprint" | "operation" | "path"
    >
  ): RelayBrowserCapability => {
    const issuedAt = Date.now()
    return {
      ...input,
      audience: relayId,
      authorizationRevision: authority.minimumRevision,
      capabilityId: `capability-${randomBytes(6).toString("hex")}`,
      expiresAt: issuedAt + 30_000,
      instanceId,
      issuedAt,
      issuer,
      issuerGeneration: authority.issuerGeneration,
      loginSessionId: "login-1",
      origin,
      subject: "user-1",
      version: 2,
    }
  }

  return {
    dataDirectory,
    instanceRoot,
    port: address.port,
    // A preview link's capability, as Hearth signs it for a media player.
    previewToken: (
      input: { operation?: "file" | "preview"; path?: string } = {}
    ) =>
      signToken(
        issuerKeys.privateKey,
        capability({
          actions: ["instance.files.download"],
          keyThumbprint: "unused",
          operation: input.operation ?? "preview",
          path: input.path ?? "clips/intro.mp4",
        })
      ),
    // Hearth raises the person's floor, as when their access is taken away.
    reviseAccess: () =>
      runtime.runPromise(
        state.reviseBrowserAuthorization(
          issuer,
          [
            {
              minimumRevision: authority.minimumRevision + 1,
              scope: { kind: "login_session", loginSessionId: "login-1" },
              subject: "user-1",
            },
          ],
          undefined,
          Date.now()
        )
      ),
    peerGrant: (peer: RelayIdentity) =>
      signToken(issuerKeys.privateKey, {
        audience: relayId,
        expiresAt: Date.now() + 60_000,
        issuedAt: Date.now(),
        issuer,
        peer: peer.fingerprint,
        sha256: packed.sha256,
        size: packed.size,
        transferId,
        version: 1,
      } satisfies RelayPeerTransferGrant),
    backupToken: (backupId: string) =>
      signToken(issuerKeys.privateKey, {
        action: "backup.download",
        audience: relayId,
        backupId,
        capabilityId: randomUUID(),
        expiresAt: Date.now() + 60_000,
        filename: "backup.zip",
        issuedAt: Date.now(),
        issuer,
        subject: "user-1",
        version: 1,
      }),
    signedRequest: async (input: {
      capabilityPath?: string
      method: "HEAD" | "PUT"
      path: string
    }) => {
      const browserKeys = generateKeyPairSync("ec", { namedCurve: "P-256" })
      const jwk = browserKeys.publicKey.export({ format: "jwk" })
      const publicKeyJwk = {
        crv: "P-256" as const,
        kty: "EC" as const,
        x: String(jwk.x),
        y: String(jwk.y),
      }
      const signed = capability({
        actions: ["instance.files.download"],
        keyThumbprint: createHash("sha256")
          .update(JSON.stringify(publicKeyJwk))
          .digest("base64url"),
        operation: "file",
        path: input.capabilityPath ?? input.path,
      })
      const nonce = randomBytes(32).toString("base64url")
      const requestedAt = Date.now()
      const proof = sign(
        "sha256",
        Buffer.from(
          relayBrowserRequestProofTranscript({
            capabilityId: signed.capabilityId,
            expiresAt: signed.expiresAt,
            instanceId,
            method: input.method,
            nonce,
            path: input.path,
            relayId,
            requestedAt,
          })
        ),
        { dsaEncoding: "ieee-p1363", key: browserKeys.privateKey }
      ).toString("base64url")
      return {
        headers: {
          Authorization: `Kiln ${signToken(issuerKeys.privateKey, signed)}`,
          Origin: origin,
          "X-Kiln-Nonce": nonce,
          "X-Kiln-Proof": proof,
          "X-Kiln-Public-Key": Buffer.from(
            JSON.stringify(publicKeyJwk)
          ).toString("base64url"),
          "X-Kiln-Requested-At": String(requestedAt),
        },
        method: input.method,
        path: `/v1/browser/files/${instanceId}?path=${encodeURIComponent(input.path)}`,
      }
    },
  }
}

function signToken(privateKey: KeyObject, payload: unknown): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${encoded}.${sign(null, Buffer.from(encoded), privateKey).toString("base64url")}`
}

function send(
  port: number,
  input: {
    body?: string
    headers?: Record<string, string>
    method: string
    path: string
  }
): Promise<{ body: Buffer; status: number }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        headers: input.headers,
        host: "127.0.0.1",
        method: input.method,
        path: input.path,
        port,
      },
      (response: IncomingMessage) => {
        const chunks: Array<Buffer> = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.once("end", () =>
          resolve({
            body: Buffer.concat(chunks),
            status: response.statusCode ?? 0,
          })
        )
      }
    )
    request.once("error", reject)
    request.end(input.body)
  })
}

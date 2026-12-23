import { defaultRoutes } from "@/lib/relay-routes"
import { generateKeyPairSync } from "node:crypto"

import { beforeEach, describe, expect, it, vi } from "vite-plus/test"
import { Effect } from "effect"
import {
  appVolumeFileRootId,
  databaseFileRootId,
  relayFileRootId,
} from "@workspace/contracts"

const fakes = vi.hoisted(() => ({
  decryptCredentials: vi.fn(),
  relayBrowserMetadata: vi.fn(),
  relayBrowserAuthorizationReady: vi.fn(),
  loadRelay: vi.fn(),
  relayRpc: vi.fn(),
  refreshUser: vi.fn(),
  requirePermissions: vi.fn(),
  revisions: vi.fn(),
}))

vi.mock("@/lib/access-control", () => ({
  isPlatformAdmin: (current: AuthenticatedUser) => current.role === "admin",
  refreshRelayAuthorizationUserEffect: fakes.refreshUser,
  requireRelayPermissionsEffect: fakes.requirePermissions,
}))

vi.mock("@/lib/environment", () => ({
  configuredKilnInstallationId: () => "kiln-test",
  kilnPublicUrl: () => new URL("https://hearth.example.com"),
}))

vi.mock("@/lib/relay-connection", () => ({
  relayBrowserAuthorizationReady: fakes.relayBrowserAuthorizationReady,
  relayConnectionBrowserMetadata: fakes.relayBrowserMetadata,
  relayRpc: fakes.relayRpc,
}))

vi.mock("@/lib/authorization-revision", () => ({
  readAuthorizationRevisionEffect: fakes.revisions,
}))

vi.mock("@/lib/relay-registry", () => ({
  decryptRelayIssuanceCredentialsEffect: fakes.decryptCredentials,
  loadEnabledRelayForIssuanceEffect: fakes.loadRelay,
}))

import type { AuthenticatedUser } from "@/lib/auth-session"
import type {
  PersistedRelay,
  RelayCredentials,
  RelayIssuanceMaterial,
} from "@/lib/relay-registry"
import {
  issueBrowserCapabilitiesForRequest,
  issueFileCapabilityForRequest,
  prepareFileTransferCapabilityForUser,
} from "@/server/relay-capability-service"

const user = {
  email: "user@example.com",
  emailVerified: true,
  id: "user-one",
  isDevelopmentBypass: false,
  name: "User",
  role: "user",
  twoFactorEnabled: false,
} satisfies AuthenticatedUser

const relay = {
  actions: ["relay.proxy.read"],
  browserOrigin: "https://relay.example.com",
  clientId: "client-one",
  controlDial: "hearth",
  controlFallback: true,
  controlRoutes: defaultRoutes("hearth"),
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: "user-one",
  enabled: true,
  fingerprint: "F".repeat(43),
  hostname: "relay.example.com",
  id: "1".repeat(12),
  issuerGeneration: 1,
  lastConnectedAt: null,
  lastError: null,
  managedEmberCount: 1,
  managedTls: true,
  name: "Relay One",
  nodeArch: "arm64",
  nodePlatform: "linux",
  nodeVersion: "24.0.0",
  paired: true,
  port: 4100,
  role: "full_access",
  uptimeChecks: true,
  uptimePool: false,
  useTls: true,
} satisfies PersistedRelay

const signerKeys = generateKeyPairSync("ed25519")
const credentials = {
  caCertificatePem: "relay-ca",
  clientId: "client-one",
  clientPrivateKeyPem: signerKeys.privateKey
    .export({ format: "pem", type: "pkcs8" })
    .toString(),
  clientPublicKeyPem: signerKeys.publicKey
    .export({ format: "pem", type: "spki" })
    .toString(),
  relayPublicKeyPem: signerKeys.publicKey
    .export({ format: "pem", type: "spki" })
    .toString(),
} satisfies RelayCredentials

const material = {
  encryptedCredentials: {
    caCertificatePem: "relay-ca",
    clientId: "client-one",
    clientPrivateKeyCiphertext: "encrypted-private-key",
    clientPublicKeyPem: credentials.clientPublicKeyPem,
    relayId: "1".repeat(12),
    relayPublicKeyPem: credentials.relayPublicKeyPem,
  },
  relay,
} satisfies RelayIssuanceMaterial

const publicKeyJwk = {
  crv: "P-256" as const,
  kty: "EC" as const,
  x: "a".repeat(43),
  y: "b".repeat(43),
}

beforeEach(() => {
  vi.clearAllMocks()
  fakes.loadRelay.mockReturnValue(Effect.succeed(material))
  fakes.requirePermissions.mockReturnValue(Effect.void)
  fakes.refreshUser.mockImplementation(({ user: current }) =>
    Effect.succeed({ revision: 7, user: current })
  )
  fakes.revisions.mockReturnValue(Effect.succeed(7))
  fakes.decryptCredentials.mockReturnValue(Effect.succeed(credentials))
  fakes.relayBrowserMetadata.mockReturnValue(null)
  fakes.relayBrowserAuthorizationReady.mockResolvedValue(1)
  fakes.relayRpc.mockResolvedValue({
    browserOrigin: "https://relay-live.example.com",
    mode: "none",
  })
})

describe("Relay capability issuance orchestration", () => {
  describe("host file capabilities", () => {
    const hostId = "7".repeat(12)
    let granted: string[]
    beforeEach(() => {
      granted = ["relay.files.read"]
      fakes.loadRelay.mockReturnValue(
        Effect.succeed({ ...material, relay: { ...relay, id: hostId } })
      )
      fakes.requirePermissions.mockImplementation(
        (input: { instanceId?: string; permissions: string[] }) =>
          !input.instanceId &&
          input.permissions.every((permission) => granted.includes(permission))
            ? Effect.void
            : Effect.fail(new Error("Permission denied"))
      )
    })
    const issue = (
      action: "instance.files.download" | "instance.files.upload",
      instanceId = relayFileRootId(hostId)
    ) =>
      issueFileCapabilityForRequest({
        action,
        instanceId,
        relayId: hostId,
        path: "etc/os-release",
        publicKeyJwk,
        authenticate: () => Promise.resolve({ sessionId: "session-one", user }),
      })
    it("uses host permissions and keeps another Relay's root outside the capability", async () => {
      expect(
        decodeCapabilityPayload(
          (await issue("instance.files.download")).capability
        )
      ).toMatchObject({
        actions: ["relay.files.download"],
        instanceId: relayFileRootId(hostId),
        resourceKind: "relay",
        operation: "file",
      })
      await expect(
        issue("instance.files.download", relayFileRootId("8".repeat(12)))
      ).rejects.toThrow()
      await expect(issue("instance.files.upload")).rejects.toThrow()
      granted = ["instance.files.read"]
      await expect(issue("instance.files.download")).rejects.toThrow()
    })
  })

  describe("a CLI's download", () => {
    const appId = "a".repeat(12)
    const root = appVolumeFileRootId(appId, "f".repeat(40))
    let granted: string[]
    beforeEach(() => {
      granted = ["instance.files.read"]
      fakes.requirePermissions.mockImplementation(
        (input: { appId?: string; permissions: string[] }) =>
          input.appId === appId &&
          input.permissions.every((permission) => granted.includes(permission))
            ? Effect.void
            : Effect.fail(new Error("Permission denied"))
      )
    })
    const issue = (rootId = root) =>
      prepareFileTransferCapabilityForUser({
        credentialId: "credential-one",
        direction: "download",
        path: "uploads/photo.jpg",
        publicKeyJwk,
        relayId: relay.id,
        rootId,
        user,
      })

    it("downloads one file of the root, for its App's file readers alone", async () => {
      expect(decodeCapabilityPayload((await issue()).capability)).toMatchObject(
        {
          actions: ["instance.files.download"],
          instanceId: root,
          path: "uploads/photo.jpg",
          resourceKind: "app",
          operation: "file",
        }
      )
      // Another App's volume is that App's to read.
      await expect(
        issue(appVolumeFileRootId("b".repeat(12), "f".repeat(40)))
      ).rejects.toThrow()
      granted = ["app.read"]
      await expect(issue()).rejects.toThrow()
    })
  })

  describe("a CLI's dump upload", () => {
    const databaseId = "d".repeat(12)
    let granted: string[]
    beforeEach(() => {
      granted = ["database.dump.import"]
      fakes.requirePermissions.mockImplementation(
        (input: { databaseId?: string; permissions: string[] }) =>
          input.databaseId === databaseId &&
          input.permissions.every((permission) => granted.includes(permission))
            ? Effect.void
            : Effect.fail(new Error("Permission denied"))
      )
    })
    const issue = (id = databaseId) =>
      prepareFileTransferCapabilityForUser({
        credentialId: "credential-one",
        direction: "upload",
        path: "import-0f6c1b2e-7d3a-4c4b-9a51-2f8e6d1c3b7a",
        publicKeyJwk,
        relayId: relay.id,
        rootId: databaseFileRootId(id),
        user,
      })

    it("uploads one dump to the database's dump folder, for its importers alone", async () => {
      expect(decodeCapabilityPayload((await issue()).capability)).toMatchObject(
        {
          actions: ["database.dump.import"],
          instanceId: databaseFileRootId(databaseId),
          path: "import-0f6c1b2e-7d3a-4c4b-9a51-2f8e6d1c3b7a",
          resourceKind: "database",
          operation: "file",
        }
      )
      await expect(issue("e".repeat(12))).rejects.toThrow()
      // Exporting its dumps doesn't let one in.
      granted = ["database.dump.export", "database.read"]
      await expect(issue()).rejects.toThrow()
    })
  })

  describe("Kiln's own logs", () => {
    beforeEach(() => {})

    const issueKilnLogs = (current: AuthenticatedUser) =>
      issueBrowserCapabilitiesForRequest({
        authenticate: () =>
          Promise.resolve({ sessionId: "session-one", user: current }),
        publicKeyJwk,
        relayId: "1".repeat(12),
        requests: [{ kind: "console", write: false }],
        resource: { id: "1".repeat(12), kind: "platform", stream: "hearth" },
      })

    it("refuses them to anyone but platform administrators, whatever they hold on the Relay", async () => {
      await expect(issueKilnLogs(user)).rejects.toThrow(
        "Only platform administrators"
      )
    })
  })

  it("refuses to sign when access is revoked during capability issuance", async () => {
    const revoked = new Error("Console access denied")
    fakes.requirePermissions
      .mockReturnValueOnce(Effect.void)
      .mockReturnValue(Effect.fail(revoked))

    await expect(
      issueBrowserCapabilitiesForRequest({
        authenticate: () => Promise.resolve({ sessionId: "session-one", user }),
        publicKeyJwk,
        relayId: "1".repeat(12),
        requests: [{ kind: "console", write: true }],
        resource: { id: "instance-one", kind: "instance" },
      })
    ).rejects.toBe(revoked)
  })
})

function decodeCapabilityPayload(capability: string): Record<string, unknown> {
  const [payload] = capability.split(".")
  if (!payload) throw new Error("Capability payload is missing")
  return JSON.parse(
    Buffer.from(payload, "base64url").toString("utf8")
  ) as Record<string, unknown>
}

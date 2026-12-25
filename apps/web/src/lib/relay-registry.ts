import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import type { LookupFunction } from "node:net"
import { TLSSocket } from "node:tls"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Option, Redacted, Result } from "effect"
import { z } from "zod"

import {
  relayPairingRequestTranscript,
  relayPairingResponseTranscript,
  relayBootstrapDiscoveryTranscript,
  relayBootstrapEnrollmentTranscript,
  relayFingerprintSchema,
  relayIdSchema,
  relaySnapshotSchema,
} from "@workspace/contracts"
import type {
  RelayPairingRequestContract,
  RelayPairingResponseContract,
} from "@workspace/contracts"
import {
  scheduleActionSchema,
  scheduleActionWithoutTargets,
} from "@workspace/contracts/schedules"

import { retryDeadlocks } from "@/effect/database-deadlocks"
import { documentRead } from "@/effect/document-reads"
import { Database, type DatabaseTransaction } from "@/effect/database"
import { loadedKilnInstallationId } from "@/effect/installation"
import { requireEmptyVariableScope } from "@/effect/value-links"
import { resourceDirectorySql } from "@/lib/instance-directory"
import {
  removePolicyReferences,
  publishPolicyChange,
} from "@/effect/security-policies"
import { forgetRelayRegistryLogins } from "@/effect/registry-logins"
import { removeUptime } from "@/effect/uptime"
import { removeRelayFromInstanceGroups } from "@/effect/instance-groups"
import {
  mapPairingHttpResponse,
  mapPairingTransportError,
  unreachablePairingError,
} from "@/lib/relay-pairing-errors"
import {
  defaultRoutes,
  direction,
  relayRoutesSchema,
  routeAddress,
  type ControlRoute,
  allowsControlDial,
  controlOrder,
  needsControlReconnect,
  type RelayControlDirection,
  type RelayControlPolicy,
} from "@/lib/relay-routes"
import {
  hearthDialUrl,
  relayControlEndpoint,
  relayControlSocketUrl,
  relayPairingOrigin,
} from "@/lib/relay-control-endpoint"
import { relayNameForNewPairing } from "@/lib/relay-names"
import { keepAllInstancesOn } from "@/lib/schedule-all-instances.server"
import { systemOwner } from "@/lib/system-schedules"
import { CredentialError, ResourceNotFoundError } from "@/effect/errors"
import { forkPromise } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { databasePool } from "@/lib/database"
import { selectRelayIds, type RelaySelection } from "@/lib/relay-selection"
import { publishResourceAccessChange } from "@/lib/access-policy-mutations"
import { workspaceForNobody } from "@/effect/own-workspaces"
import {
  settleWorkspace,
  requireMayPairAgain,
  requireMayReturn,
  workspaceForNewRelay,
} from "@/effect/workspaces"
import { databaseTable } from "@/lib/database-config"
import { betterAuthSecrets, kilnPublicUrl } from "@/lib/environment"
import {
  backfillInstanceSourceNames,
  syncInstanceRegistry,
} from "@/lib/instance-registry"
import { publishRealtimeChange } from "@/lib/realtime-source.server"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { relayPausedError } from "@/lib/relay-availability"
import { hearthSettings, readHearthSetting } from "@/lib/settings"

const RELAY_PRIVATE_KEY_PURPOSE = "kiln-relay-client-private-key"

export interface PersistedRelay extends RelayControlPolicy {
  actions: ReadonlyArray<string>
  browserOrigin: string
  clientId: string
  createdAt: string
  createdBy: string | null
  enabled: boolean
  /** Its public-key fingerprint, which authenticates it; not its ID. */
  fingerprint: string | null
  hostname: string
  id: string
  issuerGeneration: number
  lastConnectedAt: string | null
  lastError: string | null
  managedEmberCount: number | null
  managedTls: boolean
  name: string
  nodeArch: string | null
  nodePlatform: string | null
  nodeVersion: string | null
  paired: true
  port: number
  role: "custom" | "full_access" | "read_only"
  /** Whether it checks the uptime of its owner's Apps on other Relays. */
  uptimeChecks: boolean
  /** Whether it fills in for anyone's, which only one of Kiln's own does. */
  uptimePool: boolean
  useTls: boolean
}

export interface RelayPairingActor {
  canManageAnyRelay: boolean
  userId: string
}

export interface RelayCredentials {
  caCertificatePem: string | null
  clientId: string
  clientPrivateKeyPem: string
  clientPublicKeyPem: string
  relayPublicKeyPem: string
}

interface EncryptedRelayCredentials {
  caCertificatePem: string | null
  clientId: string
  clientPrivateKeyCiphertext: string
  clientPublicKeyPem: string
  relayId: string
  relayPublicKeyPem: string
}

export interface RelayIssuanceMaterial {
  encryptedCredentials: EncryptedRelayCredentials
  relay: PersistedRelay
}

export interface RelayClientAdministration {
  actions: ReadonlyArray<string>
  createdAt: number
  id: string
  lastAddress: string | null
  lastSeenAt: number | null
  name: string
  origins: ReadonlyArray<string>
  role: "custom" | "full_access" | "read_only"
  sourceCidrs: ReadonlyArray<string>
}

export interface RelayAdministration {
  audits: ReadonlyArray<{
    clientId: string | null
    event: string
    id: string
    occurredAt: number
    requestId: string | null
  }>
  clients: ReadonlyArray<RelayClientAdministration>
  invitations: ReadonlyArray<{
    actions: ReadonlyArray<string>
    createdAt: number
    expiresAt: number
    id: string
    role: "custom" | "full_access" | "read_only"
  }>
  service: z.infer<typeof relaySnapshotSchema>["relay"]
}

interface RelayMetadataRow extends RowDataPacket {
  browser_origin: string
  client_actions: string
  client_id: string
  client_role: "custom" | "full_access" | "read_only"
  control_dial: RelayControlDirection
  control_fallback: number
  control_routes: unknown
  created_at: number
  created_by: string | null
  enabled: number
  fingerprint: string | null
  hostname: string
  id: string
  issuer_generation: string | number
  last_connected_at: number | null
  last_error: string | null
  managed_ember_count: number | null
  name: string
  node_arch: string | null
  node_platform: string | null
  node_version: string | null
  port: number
  uptime_checks: number
  uptime_pool: number
  use_tls: number
}

export interface RelayRow extends RelayMetadataRow {
  client_private_key_ciphertext: string
  client_public_key: string
  relay_ca_certificate: string | null
  relay_public_key: string
  send_installation_id?: number
}

interface DirectoryRow extends RelayMetadataRow {
  managed_tls: number
}

const pairingEnvelopeSchema = z.object({
  browserOrigin: z.url().max(512),
  caCertificatePem: z.string().max(16_384).nullable(),
  controlEndpoint: z.url().max(512),
  expiresAt: z.number().int().positive(),
  // The Relay's installation ID; older Relays leave it out.
  installation: z
    .object({
      fixed: z.boolean(),
      id: z.string().min(1).max(120).nullable(),
      replace: z.boolean(),
    })
    .optional(),
  invitationId: z.uuid(),
  relayFingerprint: relayFingerprintSchema,
  relayName: z.string().trim().min(1).max(120),
  relayPublicKeyPem: z.string().min(80).max(2_048),
  token: z.string().min(32).max(512),
  version: z.literal(1),
})

export const pairingResponseSchema = z.object({
  actions: z.array(z.string().min(1).max(120)).max(128),
  clientId: relayFingerprintSchema,
  expiresAt: z.number().int().positive(),
  nonce: z.string().min(16).max(128),
  relayFingerprint: relayFingerprintSchema,
  relayId: relayIdSchema,
  relayName: z.string().trim().min(1).max(120),
  relayPublicKeyPem: z.string().min(80).max(2_048),
  role: z.enum(["custom", "full_access", "read_only"]),
  signature: z.string().min(32).max(512),
  version: z.literal(1),
})

const bootstrapDiscoverySchema = z.object({
  envelope: pairingEnvelopeSchema.omit({ token: true }),
  proof: z.string().min(32).max(512),
  serverNonce: z.string().min(16).max(128),
  tlsFingerprint: z.string().min(1).max(256),
})

const relayRoleSchema = z.enum(["custom", "full_access", "read_only"])
const relayClientAdministrationSchema = z.object({
  actions: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
  id: z.string().min(1),
  lastAddress: z.string().nullable(),
  lastSeenAt: z.number().int().nonnegative().nullable(),
  name: z.string().min(1).max(120),
  origins: z.array(z.url()),
  role: relayRoleSchema,
  sourceCidrs: z.array(z.string()),
})
const relayInvitationAdministrationSchema = z.object({
  actions: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  id: z.uuid(),
  role: relayRoleSchema,
})
const relayAuditAdministrationSchema = z.object({
  clientId: z.string().nullable(),
  event: z.string().min(1).max(120),
  id: z.string().min(1),
  occurredAt: z.number().int().nonnegative(),
  requestId: z.string().nullable(),
})
const pairingInvitationBundleSchema = z.object({
  envelope: pairingEnvelopeSchema,
  token: z.string().min(32),
  uri: z.string().startsWith("kiln-relay://pair/v1"),
})

export async function listPersistedRelays(): Promise<Array<PersistedRelay>> {
  return runAppEffect("relays.list", listPersistedRelaysEffect())
}

export const loadPersistedRelayEffect = Effect.fn("relays.find")(function* (
  id: string
) {
  const rows = yield* readRelayDirectory(selectRelayIds([id]))
  return rows.at(0) ?? null
})

export function loadPersistedRelay(id: string) {
  return runAppEffect("relays.find", loadPersistedRelayEffect(id))
}

/** The saved Relay a public-key fingerprint authenticates, if any. */
export async function loadPersistedRelayByFingerprint(
  fingerprint: string
): Promise<PersistedRelay | null> {
  const row = await findPersistedRelayRowByFingerprint(fingerprint)
  return row ? toPersistedRelay(row) : null
}

export async function findPersistedRelayRowByFingerprint(
  fingerprint: string
): Promise<RelayRow | null> {
  const [rows] = await databasePool.query<Array<RelayRow>>(
    `SELECT id, fingerprint, name, hostname, port, use_tls, browser_origin,
            client_id, client_role, client_actions, issuer_generation, enabled,
            last_connected_at, last_error, managed_ember_count,
            node_arch, node_platform, node_version, control_dial, control_fallback, control_routes, uptime_checks, uptime_pool,
            relay_public_key, relay_ca_certificate,
            client_public_key, client_private_key_ciphertext, created_by, created_at
       FROM ${databaseTable("relay")}
      WHERE fingerprint = ?
      LIMIT 1`,
    [fingerprint]
  )
  return rows[0] ?? null
}

/** A directory read has an explicit scope. Connection credentials stay in
 * the pairing, issuance and authenticated connection paths. */
export const readRelayDirectory = Effect.fn("relays.directory")(function* (
  scope: RelaySelection | "all" | "enabled"
) {
  const selection = typeof scope === "string" ? null : scope
  if (selection?.values.length === 0) return []
  const where = selection
    ? `WHERE ${selection.where("id")}`
    : scope === "enabled"
      ? "WHERE enabled = TRUE"
      : ""
  yield* Effect.annotateCurrentSpan(
    "relay.scope",
    selection ? "selected" : scope
  )
  const database = yield* Database
  const rows = yield* database.queryRows<DirectoryRow>(
    "relays_directory",
    `SELECT id, fingerprint, name, hostname, port, use_tls, browser_origin,
            client_id, client_role, client_actions, issuer_generation, enabled,
            last_connected_at, last_error, managed_ember_count,
            node_arch, node_platform, node_version, control_dial, control_fallback, control_routes, uptime_checks, uptime_pool,
            relay_ca_certificate IS NOT NULL AS managed_tls, created_by, created_at
       FROM ${databaseTable("relay")}
      ${where}
      ${selection ? "" : "ORDER BY name ASC, created_at ASC"}`,
    selection?.values ?? []
  )
  return (
    selection ? rows.filter((row) => selection.includes(row.id)) : rows
  ).map(toPersistedRelay)
})

const allRelays = documentRead(readRelayDirectory("all"))
export const listPersistedRelaysEffect = () => allRelays

export function listEnabledRelays() {
  return runAppEffect("relays.enabled", readRelayDirectory("enabled"))
}

export const loadEnabledRelayForIssuanceEffect = Effect.fn(
  "relays.issuance.load"
)(function* (id: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<RelayRow>(
    "relay_issuance",
    `SELECT id, fingerprint, name, hostname, port, use_tls, browser_origin,
            client_id, client_role, client_actions, issuer_generation, enabled,
            last_connected_at, last_error, managed_ember_count,
            node_arch, node_platform, node_version, control_dial, control_fallback, control_routes, uptime_checks, uptime_pool,
            relay_public_key, relay_ca_certificate,
            client_public_key, client_private_key_ciphertext, created_by, created_at
       FROM ${databaseTable("relay")}
      WHERE id = ? AND enabled = TRUE
      LIMIT 1`,
    [id]
  )
  const row = rows[0]
  if (!row) {
    return yield* ResourceNotFoundError.make({
      resource: "relay",
      message: "Relay is not available",
    })
  }
  return {
    encryptedCredentials: encryptedRelayCredentials(row),
    relay: toPersistedRelay(row),
  } satisfies RelayIssuanceMaterial
})

export const decryptRelayIssuanceCredentialsEffect = Effect.fn(
  "relays.issuance.decryptCredentials"
)(function* (material: RelayIssuanceMaterial) {
  return yield* decryptRelayCredentialsEffect(material.encryptedCredentials)
})

/**
 * Pairs a Relay from a pairing link, and applies the choice about its
 * installation ID: "use" sets this Kiln's, "keep" leaves the Relay's.
 * Returns why the ID wasn't replaced, when replacing it failed.
 */
export async function pairPersistedRelay(
  pairingUri: string,
  actor: RelayPairingActor,
  installation: "keep" | "use",
  options: {
    readonly uptimeChecks?: boolean | undefined
    readonly workspaceId?: string | undefined
  } = {}
): Promise<{ installationWarning: string | null; relay: PersistedRelay }> {
  const envelope = decodePairingUri(pairingUri)
  const relay = await pairWithEnvelope(
    envelope,
    {
      bootstrapProof: null,
      token: envelope.token,
    },
    undefined,
    actor.userId,
    actor.canManageAnyRelay ? null : actor.userId,
    // An older Relay reports no ID, and replaces its own with any it's sent,
    // so it's sent only when someone said to.
    installation === "use",
    options.uptimeChecks,
    options.workspaceId
  )
  const reported = envelope.installation
  const hearthInstallationId = loadedKilnInstallationId()
  if (
    installation !== "use" ||
    !reported?.replace ||
    reported.id === null ||
    hearthInstallationId === null ||
    reported.id === hearthInstallationId
  ) {
    return { installationWarning: null, relay }
  }
  const { reconnectRelayConnection, relayRpc } =
    await import("@/lib/relay-connection")
  return Effect.runPromise(
    Effect.tryPromise(() =>
      relayRpc(
        relay,
        "relay.installation.replace",
        {
          expectedInstallationId: reported.id,
          installationId: hearthInstallationId,
        },
        30_000,
        actor.userId
      )
    ).pipe(
      // The Relay takes what Hearth proves about itself only as it connects.
      Effect.tap(() => Effect.sync(() => reconnectRelayConnection(relay.id))),
      Effect.as({ installationWarning: null, relay }),
      Effect.catch((cause) =>
        Effect.succeed({
          installationWarning: `The Relay kept its installation ID: ${cause instanceof Error ? cause.message : String(cause)}`,
          relay,
        })
      )
    )
  )
}

export async function previewPairingUri(pairingUri: string) {
  const envelope = decodePairingUri(pairingUri)
  const existing = await findPersistedRelayRowByFingerprint(
    envelope.relayFingerprint
  )
  return {
    browserOrigin: envelope.browserOrigin,
    controlEndpoint: envelope.controlEndpoint,
    existingRelayName: existing?.name ?? null,
    existingRelayId: existing?.id ?? null,
    expiresAt: envelope.expiresAt,
    hearthInstallationId: loadedKilnInstallationId(),
    // Null for an older Relay, which doesn't say.
    installation: envelope.installation ?? null,
    managedTls: envelope.caCertificatePem !== null,
    mode: existing ? ("repair" as const) : ("add" as const),
    relayFingerprint: envelope.relayFingerprint,
    relayName: envelope.relayName,
  }
}

export async function getRelayAdministration(
  relayId: string
): Promise<RelayAdministration> {
  const [relay, { relayRpc }] = await Promise.all([
    requiredPersistedRelay(relayId),
    import("@/lib/relay-connection"),
  ])
  const [audits, clients, invitations, snapshot] = await Promise.all([
    relayRpc(relay, "relay.audit.list", { limit: 50 }, 5_000).then((value) =>
      z.array(relayAuditAdministrationSchema).parse(value)
    ),
    relayRpc(relay, "relay.clients.list", {}, 5_000).then((value) =>
      z.array(relayClientAdministrationSchema).parse(value)
    ),
    relayRpc(relay, "relay.pairing.list", {}, 5_000).then((value) =>
      z.array(relayInvitationAdministrationSchema).parse(value)
    ),
    relayRpc(relay, "relay.snapshot", {}, 5_000).then((value) =>
      relaySnapshotSchema.parse(value)
    ),
  ])
  return { audits, clients, invitations, service: snapshot.relay }
}

export async function createRelayPairingInvitation(
  input: {
    relayId: string
    role: "full_access" | "read_only"
  },
  subject: string
) {
  const [relay, { relayRpc }] = await Promise.all([
    requiredPersistedRelay(input.relayId),
    import("@/lib/relay-connection"),
  ])
  return pairingInvitationBundleSchema.parse(
    await relayRpc(
      relay,
      "relay.pairing.create",
      { role: input.role },
      5_000,
      subject
    )
  )
}

export async function revokeRelayPairingInvitation(
  input: {
    invitationId: string
    relayId: string
  },
  subject: string
): Promise<boolean> {
  const [relay, { relayRpc }] = await Promise.all([
    requiredPersistedRelay(input.relayId),
    import("@/lib/relay-connection"),
  ])
  const result = z
    .object({ revoked: z.boolean() })
    .parse(
      await relayRpc(
        relay,
        "relay.pairing.revoke",
        { invitationId: input.invitationId },
        5_000,
        subject
      )
    )
  return result.revoked
}

export async function updateRelayClientPolicy(
  input: {
    actions?: ReadonlyArray<string>
    clientId: string
    name: string
    relayId: string
    role: "custom" | "full_access" | "read_only"
    sourceCidrs: ReadonlyArray<string>
  },
  subject: string
) {
  const [relay, { relayRpc }] = await Promise.all([
    requiredPersistedRelay(input.relayId),
    import("@/lib/relay-connection"),
  ])
  const response = z
    .object({
      actions: z.array(z.string()),
      clientId: z.string(),
      role: relayRoleSchema,
      updated: z.boolean(),
    })
    .parse(
      await relayRpc(
        relay,
        "relay.clients.update",
        {
          actions: input.actions,
          clientId: input.clientId,
          name: input.name,
          role: input.role,
          sourceCidrs: input.sourceCidrs,
        },
        5_000,
        subject
      )
    )
  if (response.updated && input.clientId === relay.clientId) {
    await databasePool.execute(
      `UPDATE ${databaseTable("relay")}
          SET client_role = ?, client_actions = ?, updated_at = ?
        WHERE id = ?`,
      [response.role, JSON.stringify(response.actions), Date.now(), relay.id]
    )
  }
  return response
}

export async function revokeRelayClient(
  input: {
    clientId: string
    relayId: string
  },
  subject: string
): Promise<boolean> {
  const [relay, { relayRpc }] = await Promise.all([
    requiredPersistedRelay(input.relayId),
    import("@/lib/relay-connection"),
  ])
  const response = z
    .object({ revoked: z.boolean() })
    .parse(
      await relayRpc(
        relay,
        "relay.clients.revoke",
        { clientId: input.clientId },
        5_000,
        subject
      )
    )
  return response.revoked
}

export async function renamePersistedRelay(
  input: {
    name: string
    relayId: string
  },
  subject?: string
): Promise<PersistedRelay> {
  const [relay, { relayRpc }] = await Promise.all([
    requiredPersistedRelay(input.relayId),
    import("@/lib/relay-connection"),
  ])
  const renamed = z
    .object({ id: z.string(), name: z.string().min(1).max(120) })
    .parse(
      await relayRpc(
        relay,
        "relay.rename",
        { name: input.name },
        5_000,
        subject
      )
    )
  await databasePool.execute(
    `UPDATE ${databaseTable("relay")} SET name = ?, updated_at = ? WHERE id = ?`,
    [renamed.name, Date.now(), relay.id]
  )
  const updated = await requiredPersistedRelay(relay.id)
  publishRelayCollectionChange(relay.id)
  return updated
}

export async function initializeRelayFromEnvironment(): Promise<PersistedRelay | null> {
  if ((await listPersistedRelays()).length > 0) return null
  const configuredToken = readHearthSetting(hearthSettings.relayBootstrapToken)
  const configuredHost = readHearthSetting(hearthSettings.relayHost)
  if (Option.isNone(configuredToken) || Option.isNone(configuredHost)) {
    return null
  }
  const token = Redacted.value(configuredToken.value)
  const port = readHearthSetting(hearthSettings.relayPort)
  const clientNonce = randomBytes(32).toString("base64url")
  const publicUrl = new URL(
    Option.getOrElse(
      readHearthSetting(hearthSettings.relayPublicUrl),
      () => `https://${formatHost(configuredHost.value)}:${port}`
    )
  )
  const discovered = await getBootstrapDiscovery(
    new URL(`/v1/bootstrap?nonce=${encodeURIComponent(clientNonce)}`, publicUrl)
  )
  const bootstrap = bootstrapDiscoverySchema.parse(discovered.payload)
  if (
    bootstrap.tlsFingerprint !== "edge-terminated" &&
    bootstrap.tlsFingerprint !== discovered.tlsFingerprint
  ) {
    throw new Error(
      "Relay bootstrap response did not match its TLS certificate"
    )
  }
  const transcript = relayBootstrapDiscoveryTranscript({
    clientNonce,
    controlEndpoint: bootstrap.envelope.controlEndpoint,
    expiresAt: bootstrap.envelope.expiresAt,
    invitationId: bootstrap.envelope.invitationId,
    relayFingerprint: bootstrap.envelope.relayFingerprint,
    relayPublicKeyPem: bootstrap.envelope.relayPublicKeyPem,
    serverNonce: bootstrap.serverNonce,
    tlsFingerprint: bootstrap.tlsFingerprint,
  })
  const expectedProof = createHmac("sha256", token).update(transcript).digest()
  const actualProof = Buffer.from(bootstrap.proof, "base64url")
  if (
    expectedProof.length !== actualProof.length ||
    !timingSafeEqual(expectedProof, actualProof)
  ) {
    throw new Error("Relay bootstrap proof is invalid")
  }
  const envelope = pairingEnvelopeSchema.parse({
    ...bootstrap.envelope,
    token,
  })
  return pairWithEnvelope(
    envelope,
    { bootstrapProof: "pending", token: null },
    publicUrl
  )
}

export async function maintainPersistedRelayConnections(): Promise<void> {
  const persisted = await listPersistedRelays()
  const relays = persisted.filter((relay) => relay.enabled)
  const { relayRpc } = await import("@/lib/relay-connection")
  // A paused Relay must hear it's paused, even if it was away when it was
  // paused and Hearth restarted since: this connects to it, and the
  // connection keeps telling it.
  const { setRelayPause } = await import("@/lib/relay-connection")
  for (const relay of persisted) {
    if (!relay.enabled) void setRelayPause(relay, true)
  }
  await Promise.allSettled(
    relays.map(async (relay) => {
      const freshSnapshot = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            try: async () =>
              relaySnapshotSchema.parse(
                await relayRpc(relay, "relay.snapshot", {}, 5_000)
              ),
            catch: (cause) => cause,
          })
        )
      )
      // Reconcile once at startup with a fresh snapshot. Afterwards Hearth's
      // own create and delete paths add and remove records, and the live
      // directory worker only refreshes them.
      if (Result.isSuccess(freshSnapshot)) {
        await syncInstanceRegistry(relay.id, freshSnapshot.success.instances)
        return
      }
      const fallback = await cachedRelaySnapshotFallback(relay.id)
      if (fallback) {
        await backfillInstanceSourceNames(relay.id, fallback.instances)
      }
    })
  )
}

async function cachedRelaySnapshotFallback(relayId: string) {
  const { cachedRelayFallbackJsonEffect, relayCachePolicy } =
    await import("@/lib/relay-client")
  return runAppEffect(
    "relay.snapshotFallback",
    cachedRelayFallbackJsonEffect({
      decode: relaySnapshotSchema.parse,
      policy: relayCachePolicy.snapshot(relayId),
    })
  )
}

async function pairWithEnvelope(
  envelope: z.infer<typeof pairingEnvelopeSchema>,
  credential: { bootstrapProof: string | null; token: string | null },
  enrollmentOrigin?: URL,
  subject?: string,
  creatorUserId: string | null = null,
  sendInstallationId?: boolean,
  uptimeChecks?: boolean,
  workspaceId?: string
) {
  if (envelope.expiresAt <= Date.now()) {
    throw new Error("This Relay pairing invitation has expired")
  }
  const relayKeyFingerprint = publicKeyFingerprint(envelope.relayPublicKeyPem)
  if (relayKeyFingerprint !== envelope.relayFingerprint) {
    throw new Error("Relay pairing identity fingerprint does not match")
  }
  const controlEndpoint = new URL(envelope.controlEndpoint)
  const browserOrigin = new URL(envelope.browserOrigin)
  if (
    (controlEndpoint.protocol !== "wss:" &&
      controlEndpoint.protocol !== "ws:") ||
    controlEndpoint.pathname !== "/v1/socket" ||
    controlEndpoint.hostname !== browserOrigin.hostname ||
    effectivePort(controlEndpoint) !== effectivePort(browserOrigin)
  ) {
    throw new Error("Relay pairing endpoints do not describe one listener")
  }
  if (
    controlEndpoint.protocol === "wss:" &&
    browserOrigin.protocol !== "https:"
  ) {
    throw new Error("Secure Relay control requires a secure browser origin")
  }
  if (
    controlEndpoint.protocol === "ws:" &&
    browserOrigin.protocol !== "http:"
  ) {
    throw new Error("Development Relay endpoints must use matching protocols")
  }

  const existing = await findPersistedRelayRowByFingerprint(
    envelope.relayFingerprint
  )
  if (existing && existing.relay_public_key !== envelope.relayPublicKeyPem) {
    throw new Error(
      "The saved Relay identity does not match this pairing invitation"
    )
  }
  if (creatorUserId && existing) {
    await runAppEffect(
      "relay.pairing.again",
      requireMayPairAgain(existing.id, creatorUserId)
    )
  }
  if (existing && !allowsControlDial(toPersistedRelay(existing), "hearth")) {
    throw new Error(
      "This Relay only dials out. Use a join link to pair it again."
    )
  }
  // One Relay per address: a machine set up again under a new identity
  // still has its old one here.
  const [holders] = await databasePool.query<Array<RelayRow>>(
    `SELECT name FROM ${databaseTable("relay")}
      WHERE hostname = ? AND port = ?
        AND (fingerprint IS NULL OR fingerprint <> ?)
      LIMIT 1`,
    [
      controlEndpoint.hostname,
      effectivePort(controlEndpoint),
      envelope.relayFingerprint,
    ]
  )
  if (holders[0]) {
    throw new Error(
      `${holders[0].name} is already at this Relay's address; remove it first`
    )
  }
  // A Relay keeps its identity when its SQLite state is rebuilt. Reuse
  // Hearth's client identity so Relay can enroll it again without replacing
  // Hearth's Relay row and cascading away instance activity or pins.
  const keys = existing
    ? {
        privateKey: decryptPrivateKey(existing.client_private_key_ciphertext)
          .plaintext,
        publicKey: existing.client_public_key,
      }
    : generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      })
  if (existing && publicKeyFingerprint(keys.publicKey) !== existing.client_id) {
    throw new Error("The saved Hearth client identity is invalid")
  }
  const nonce = randomBytes(32).toString("base64url")
  const requestBase = {
    hearthName: `Hearth on ${kilnPublicUrl().hostname}`,
    hearthOrigin: kilnPublicUrl().origin,
    invitationId: envelope.invitationId,
    nonce,
    publicKeyPem: keys.publicKey,
    version: 1 as const,
  }
  const bootstrapProof = credential.bootstrapProof
    ? createHmac("sha256", envelope.token)
        .update(relayBootstrapEnrollmentTranscript(requestBase))
        .digest("base64url")
    : null
  const unsignedRequest: Omit<RelayPairingRequestContract, "signature"> = {
    ...requestBase,
    bootstrapProof,
    token: credential.token,
  }
  const request: RelayPairingRequestContract = {
    ...unsignedRequest,
    signature: sign(
      null,
      Buffer.from(
        relayPairingRequestTranscript({ ...unsignedRequest, signature: "" })
      ),
      keys.privateKey
    ).toString("base64url"),
  }
  const response = pairingResponseSchema.parse(
    await postPairingRequest(
      new URL(
        "/v1/pair",
        relayPairingOrigin({
          browserOrigin,
          caCertificatePem: envelope.caCertificatePem,
          enrollmentOrigin,
        })
      ),
      envelope.caCertificatePem,
      request
    )
  )
  verifyPairingResponse(envelope, nonce, response)
  if (response.clientId !== publicKeyFingerprint(keys.publicKey)) {
    throw new Error("Relay paired an unexpected Hearth client identity")
  }
  if (existing && response.clientId !== existing.client_id) {
    throw new Error("Relay repair returned a different Hearth client identity")
  }
  // Its ID, which it signed with its key.
  const relayId = response.relayId
  if (existing && existing.id !== relayId) {
    throw new Error("The Relay answered with a different ID than Hearth saved")
  }

  const initialName = existing
    ? response.relayName
    : relayNameForNewPairing(
        response.relayName,
        (await listPersistedRelays()).map((relay) => relay.name)
      )
  const encryptedPrivateKey = encryptPrivateKey(keys.privateKey)
  await runAppEffect(
    "relay.pairing.persist",
    persistPairedRelayEffect({
      browserOrigin: browserOrigin.origin,
      clientActions: JSON.stringify(response.actions),
      clientId: response.clientId,
      clientPrivateKeyCiphertext: encryptedPrivateKey,
      clientPublicKey: keys.publicKey,
      clientRole: response.role,
      createdBy: subject ?? null,
      creatorUserId,
      expectedExisting: existing !== null,
      fingerprint: envelope.relayFingerprint,
      hostname: controlEndpoint.hostname,
      id: relayId,
      name: initialName,
      port: effectivePort(controlEndpoint),
      relayCaCertificate: envelope.caCertificatePem,
      relayPublicKey: envelope.relayPublicKeyPem,
      ...(sendInstallationId === undefined ? {} : { sendInstallationId }),
      uptimeChecks,
      workspaceId: workspaceId ?? null,
      useTls: controlEndpoint.protocol === "wss:",
    })
  )
  if (existing) {
    const { closeRelayConnection } = await import("@/lib/relay-connection")
    closeRelayConnection(relayId)
  }
  return Effect.runPromise(
    registryOperation(async () => {
      if (!existing && initialName !== response.relayName) {
        await renamePersistedRelay(
          {
            name: initialName,
            relayId,
          },
          subject
        )
      }
      const checked = await inspectPersistedRelay(relayId)
      publishPairedRelay(checked.id)
      return checked
    }).pipe(
      Effect.catch((cause) =>
        (existing
          ? Effect.void
          : registryOperation(() => deletePersistedRelay(relayId)).pipe(
              Effect.asVoid
            )
        ).pipe(Effect.flatMap(() => Effect.fail(cause)))
      )
    )
  )
}

interface RelayAdderRow extends RowDataPacket {
  role: string | null
}

// The workspace a Relay being paired goes to, with room held for it. One
// Hearth's own environment adds is nobody's.
const newRelayWorkspace = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    readonly createdBy: string | null
    readonly creatorUserId: string | null
    readonly fingerprint: string
    readonly id: string
    readonly workspaceId: string | null
  },
  person: RelayAdderRow | undefined,
  // Whether Hearth had a Relay with its ID before.
  known: boolean
) {
  if (!input.createdBy || !person) return yield* workspaceForNobody(transaction)
  const workspaceId = yield* workspaceForNewRelay(
    transaction,
    input.createdBy,
    input.workspaceId
  )
  if (known)
    yield* requireMayReturn(
      transaction,
      {
        // Who doesn't administer the platform is named as its creator, unless
        // they came to since.
        admin: input.creatorUserId === null || person.role === "admin",
        id: input.createdBy,
        relayCreator: person.role === "relay_creator",
      },
      {
        fingerprint: input.fingerprint,
        id: input.id,
        to: workspaceId,
      }
    )
  return workspaceId
})

export function persistPairedRelayEffect(input: {
  // Run in the same transaction, as a join recording that its Relay is
  // saved: when it fails, nothing is saved.
  alsoInTransaction?: (
    transaction: DatabaseTransaction
  ) => Effect.Effect<void, Error>
  browserOrigin: string
  clientActions: string
  clientId: string
  clientPrivateKeyCiphertext: string
  clientPublicKey: string
  clientRole: "custom" | "full_access" | "read_only"
  createdBy: string | null
  creatorUserId: string | null
  expectedExisting: boolean
  /** Its public-key fingerprint, which authenticates it. */
  fingerprint: string
  hostname: string
  /** Its instance ID, which it chose and signed. */
  id: string
  name: string
  port: number
  relayCaCertificate: string | null
  relayPublicKey: string
  // Which side opens the control connection; left as it was on a saved
  // Relay when not given, and Hearth for a new one.
  controlDial?: RelayControlDirection
  // Whether Hearth sends its installation ID when it connects; left as it
  // was on a saved Relay when not given.
  sendInstallationId?: boolean
  // Whether it checks the uptime of Apps on other Relays; left as it was on
  // a saved Relay, and on for a new one when not given.
  uptimeChecks?: boolean | undefined
  useTls: boolean
  // The workspace a new Relay goes to; the first of theirs with room when
  // null. One Hearth has stays where it is.
  workspaceId: string | null
}) {
  return Effect.gen(function* () {
    if (input.creatorUserId && input.createdBy !== input.creatorUserId) {
      return yield* Effect.fail(new Error("Invalid Relay creator ownership"))
    }
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("relay.pairing.persist", (transaction) =>
      Effect.gen(function* () {
        // Held first, as a change of their role does, so that one can't slip
        // in between.
        const [person] = yield* transaction.queryRows<RelayAdderRow>(
          `SELECT role FROM ${databaseTable("user")}
            WHERE id = ? FOR UPDATE`,
          [input.createdBy ?? ""]
        )
        const [persisted] = yield* transaction.queryRows(
          `SELECT id FROM ${databaseTable("relay")}
            WHERE id = ? LIMIT 1 FOR UPDATE`,
          [input.id]
        )
        if ((persisted !== undefined) !== input.expectedExisting) {
          return yield* Effect.fail(
            new Error("Relay pairing state changed. Try again.")
          )
        }
        if (input.creatorUserId && persisted)
          yield* requireMayPairAgain(input.id, input.creatorUserId, transaction)

        // Its ID is reserved like any instance's; one another instance
        // holds refuses the pairing. A Relay is where it is, so the
        // directory finds it as it finds what runs on it.
        const reserved = yield* transaction.execute(
          `INSERT IGNORE INTO ${databaseTable("instance_id")}
             (id, kind, relay_id, request_key, created_at)
           VALUES (?, 'relay', ?, NULL, ?)`,
          [input.id, input.id, now]
        )
        yield* transaction.execute(
          `UPDATE ${databaseTable("instance_id")} SET relay_id = id
            WHERE id = ? AND kind = 'relay' AND relay_id IS NULL`,
          [input.id]
        )
        const holders = yield* transaction.queryRows<
          RowDataPacket & { kind: string }
        >(`SELECT kind FROM ${databaseTable("instance_id")} WHERE id = ?`, [
          input.id,
        ])
        if (holders[0]?.kind !== "relay") {
          return yield* Effect.fail(
            new Error("Another instance already has this Relay's ID")
          )
        }
        if (persisted) {
          yield* transaction.execute(
            `UPDATE ${databaseTable("relay")}
                  SET fingerprint = ?, name = ?, hostname = ?, port = ?, use_tls = ?,
                      browser_origin = ?, relay_public_key = ?,
                      relay_ca_certificate = ?, client_id = ?,
                      client_public_key = ?, client_private_key_ciphertext = ?,
                      client_role = ?, client_actions = ?, enabled = TRUE,
                      issuer_generation = issuer_generation + 1,
                      send_installation_id = COALESCE(?, send_installation_id),
                      control_dial = IF(control_fallback AND control_routes IS NULL, COALESCE(?, control_dial), control_dial),
                      last_error = NULL, updated_at = ?
                WHERE id = ?`,
            [
              input.fingerprint,
              input.name,
              input.hostname,
              input.port,
              input.useTls,
              input.browserOrigin,
              input.relayPublicKey,
              input.relayCaCertificate,
              input.clientId,
              input.clientPublicKey,
              input.clientPrivateKeyCiphertext,
              input.clientRole,
              input.clientActions,
              input.sendInstallationId ?? null,
              input.controlDial ?? null,
              now,
              input.id,
            ]
          )
        } else {
          const workspaceId = yield* newRelayWorkspace(
            transaction,
            input,
            person,
            reserved.affectedRows === 0
          )
          yield* transaction.execute(
            `INSERT INTO ${databaseTable("relay")} (
                id, fingerprint, name, hostname, port, use_tls, browser_origin,
                relay_public_key, relay_ca_certificate,
                client_id, client_public_key, client_private_key_ciphertext,
                client_role, client_actions, enabled, created_by,
                workspace_id, send_installation_id, control_dial, uptime_checks,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?, ?, ?, ?, ?, ?)`,
            [
              input.id,
              input.fingerprint,
              input.name,
              input.hostname,
              input.port,
              input.useTls,
              input.browserOrigin,
              input.relayPublicKey,
              input.relayCaCertificate,
              input.clientId,
              input.clientPublicKey,
              input.clientPrivateKeyCiphertext,
              input.clientRole,
              input.clientActions,
              input.createdBy,
              workspaceId,
              input.sendInstallationId ?? true,
              input.controlDial ?? "hearth",
              input.uptimeChecks ?? true,
              now,
              now,
            ]
          )
        }
        if (input.alsoInTransaction) {
          yield* input.alsoInTransaction(transaction)
        }
      })
    )
  }).pipe(retryDeadlocks)
}

// Each setting not given is left as it was, in the same statement, so two
// changes to different settings both stand.
export async function updatePersistedRelay(input: {
  canRestrict: boolean
  // Which side opens the control connection.
  controlDial?: RelayControlDirection | undefined
  controlFallback?: boolean | undefined
  controlRoutes?: ControlRoute[] | undefined
  hostname?: string | undefined
  id: string
  port?: number | undefined
  uptimeChecks?: boolean | undefined
  uptimePool?: boolean | undefined
  useTls?: boolean | undefined
}): Promise<PersistedRelay> {
  const before = await loadPersistedRelay(input.id)
  if (!before) throw new Error("Relay not found")
  const fallback = input.controlFallback ?? before.controlFallback
  const routes = input.controlRoutes ?? before.controlRoutes
  const next = {
    controlDial: input.controlDial ?? before.controlDial,
    controlFallback: fallback,
    controlRoutes: routes,
  }
  const [first] = controlOrder(next)
  if (!first) throw new Error("Keep at least one allowed route enabled.")
  next.controlDial = direction(first)
  if (
    !input.canRestrict &&
    (fallback !== before.controlFallback ||
      (!fallback && next.controlDial !== before.controlDial))
  ) {
    throw new Error(
      "Only a platform administrator can change a connection restriction."
    )
  }
  if (input.uptimePool !== undefined) {
    if (!input.canRestrict)
      throw new Error(
        "Only a platform administrator can have a Relay check other people's Apps."
      )
    const { kilnOwnedEffect } = await import("@/effect/relay-owners")
    const kilnOwned = await runAppEffect("relays.kilnOwned", kilnOwnedEffect())
    if (input.uptimePool && !kilnOwned(before))
      throw new Error(
        "Only a platform administrator's Relay can check other people's Apps."
      )
  }
  const changed =
    next.controlDial !== before.controlDial ||
    fallback !== before.controlFallback ||
    JSON.stringify(routes) !== JSON.stringify(before.controlRoutes)
  if (changed) {
    const target = hearthDialUrl()
    const direct = relayControlSocketUrl(relayControlEndpoint(before))
    const addresses = routes.map((r) =>
      routeAddress(r, direct, target)?.toLowerCase()
    )
    if (new Set(addresses).size !== addresses.length)
      throw new Error("That route already exists.")
    if (next.controlDial === "relay" && !target)
      throw new Error(
        "Configure Hearth’s Relay dial URL before choosing dial out."
      )
    if (
      !allowsControlDial(next, "hearth") &&
      !allowsControlDial(before, "relay")
    ) {
      throw new Error(
        "Enable dial out alongside dial in first so Hearth can send its address to the Relay."
      )
    }
  }
  // One that checks nothing is no longer shared, or whoever turned its checks
  // on again would share it, administrator or not.
  const [result] = await databasePool.execute<
    import("mysql2/promise").ResultSetHeader
  >(
    `UPDATE ${databaseTable("relay")}
        SET hostname = COALESCE(?, hostname), port = COALESCE(?, port),
            use_tls = COALESCE(?, use_tls),
            control_dial = COALESCE(?, control_dial),
            control_fallback = COALESCE(?, control_fallback),
            control_routes = COALESCE(?, control_routes),
            uptime_checks = COALESCE(?, uptime_checks),
            uptime_pool = IF(uptime_checks, COALESCE(?, uptime_pool), 0),
            updated_at = ?
      WHERE id = ?`,
    [
      input.hostname ?? null,
      input.port ?? null,
      input.useTls ?? null,
      changed ? next.controlDial : null,
      input.controlFallback ?? null,
      changed ? JSON.stringify(routes) : null,
      input.uptimeChecks ?? null,
      input.uptimePool ?? null,
      Date.now(),
      input.id,
    ]
  )
  if (result.affectedRows !== 1) throw new Error("Relay not found")
  if (changed) {
    const { activeRelayRoute, closeRelayConnection } =
      await import("@/lib/relay-connection")
    if (needsControlReconnect(before, next, activeRelayRoute(input.id)?.id)) {
      closeRelayConnection(input.id)
    }
  }
  const relay = await inspectPersistedRelay(input.id)
  publishRelayCollectionChange(relay.id)
  return relay
}

// Keeps what a connected Relay reports as where browsers reach it, so it
// follows a Relay that moved even if Hearth was away when it did.
export async function rememberRelayBrowserOrigin(
  id: string,
  browserOrigin: string
): Promise<void> {
  const [result] = await databasePool.execute<
    import("mysql2/promise").ResultSetHeader
  >(
    `UPDATE ${databaseTable("relay")}
        SET browser_origin = ?, updated_at = ?
      WHERE id = ? AND browser_origin <> ?`,
    [browserOrigin, Date.now(), id, browserOrigin]
  )
  if (result.affectedRows > 0) publishRelayCollectionChange(id)
}

export async function setPersistedRelayEnabled(
  id: string,
  enabled: boolean
): Promise<PersistedRelay> {
  const relay = await runAppEffect(
    "relays.setEnabled",
    setPersistedRelayEnabledEffect(id, enabled)
  )
  if (!enabled) {
    const { wakeAuthorizationDelivery } =
      await import("@/lib/authorization-delivery")
    wakeAuthorizationDelivery(id)
  }
  // The Relay freezes itself while paused. Its connection keeps telling it
  // until it has the pause or resume, even if it's away now.
  const { setRelayPause } = await import("@/lib/relay-connection")
  await setRelayPause(relay, !enabled)
  if (enabled) {
    // It took no settings while paused, nor a log drain.
    const [{ offerKilnSettings }, { offerLogDrain }] = await Promise.all([
      import("@/server/kiln-settings.server"),
      import("@/server/log-drain.server"),
    ])
    offerKilnSettings(id)
    offerLogDrain(id)
  }
  publishRelayCollectionChange(id)
  return relay
}

export const setPersistedRelayEnabledEffect = Effect.fn("relays.setEnabled")(
  function* (id: string, enabled: boolean) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const result = yield* database.execute(
      "relay_set_enabled",
      `UPDATE ${databaseTable("relay")}
          SET enabled = ?,
              issuer_generation = issuer_generation + IF(? = FALSE, 1, 0),
              updated_at = ?
        WHERE id = ?`,
      [enabled, enabled, now, id]
    )
    if (result.affectedRows !== 1) {
      return yield* Effect.fail(
        ResourceNotFoundError.make({
          resource: "relay",
          message: "Relay not found",
        })
      )
    }
    const relay = yield* loadPersistedRelayEffect(id)
    if (!relay) {
      return yield* Effect.fail(
        ResourceNotFoundError.make({
          resource: "relay",
          message: "Relay was updated but could not be read back",
        })
      )
    }
    return relay
  }
)

export const deletePersistedRelayEffect = Effect.fn("relay.deletePersisted")(
  function* (id: string) {
    const db = yield* Database
    const now = yield* Clock.currentTimeMillis
    const remove = db.transaction("relay.deletePersisted", (transaction) =>
      Effect.gen(function* () {
        yield* transaction.execute(
          `UPDATE ${databaseTable("invitation")}
              SET revoked_at = ?
            WHERE relay_id = ?
              AND accepted_at IS NULL
              AND revoked_at IS NULL`,
          [now, id]
        )
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("access_grant")} WHERE relay_id = ?`,
          [id]
        )
        // Deployments name their instance and Relay without a foreign key,
        // so they don't go with the Relay's Apps and game servers on their
        // own.
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("deployment")} WHERE relay_id = ?`,
          [id]
        )
        // A join still adding this Relay can't finish without it: it ends,
        // its worker stops at its next write, and the Relay may join again.
        yield* transaction.execute(
          `UPDATE ${databaseTable("relay_join")}
              SET state = 'revoked', claimed_fingerprint = NULL,
                  lease_until = NULL, claim_generation = claim_generation + 1,
                  client_private_key_ciphertext = NULL, updated_at = ?
            WHERE claimed_fingerprint IN (
                    SELECT fingerprint FROM ${databaseTable("relay")} WHERE id = ?
                  )
              AND state IN ('confirming', 'needs_review')`,
          [now, id]
        )
        // A tunnel being deleted that had its last gateway here is ready to
        // finish deleting, at its operation's next round.
        yield* transaction.execute(
          `UPDATE ${databaseTable("tunnel")} tunnel
             JOIN ${databaseTable("tunnel_gateway")} target
               ON target.tunnel_id = tunnel.id
              AND target.relay_id = ?
              SET tunnel.cleanup_attempts = 0,
                  tunnel.cleanup_next_attempt_at = ?,
                  tunnel.cleanup_last_error = NULL,
                  tunnel.updated_at = ?
            WHERE tunnel.deletion_requested_at IS NOT NULL
              AND NOT EXISTS (
                SELECT 1
                  FROM ${databaseTable("tunnel_gateway")} remaining
                 WHERE remaining.tunnel_id = tunnel.id
                   AND remaining.relay_id <> ?
              )`,
          [id, now, now, id]
        )
        // Its gateways went with it.
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("tunnel_gateway")} WHERE relay_id = ?`,
          [id]
        )
        // All instances is kept on a Relay only to have somewhere to keep
        // it, so it moves to another, and the steps that name it with it.
        const [heir] = yield* transaction.queryRows<
          RowDataPacket & { id: string }
        >(
          `SELECT id FROM ${databaseTable("relay")}
            WHERE id <> ? AND enabled = TRUE
            ORDER BY name, created_at LIMIT 1`,
          [id]
        )
        if (heir) yield* keepAllInstancesOn(transaction, heir.id, now, id)
        // Its schedule targets go with it. A schedule that targets only
        // this Relay and no tag is left with nothing to run, so it's
        // deleted, as when its last target is. One of Kiln's own comes back
        // on the next Relay Kiln runs on, on or off as it was.
        yield* transaction.execute(
          `UPDATE ${databaseTable("schedule")} schedule
              SET schedule.enabled = IF(schedule.created_by = ?,
                                        schedule.enabled, FALSE),
                  schedule.deleted_at = ?,
                  schedule.revision = schedule.revision + 1,
                  schedule.updated_at = ?
            WHERE schedule.deleted_at IS NULL
              AND EXISTS (
                SELECT 1 FROM ${databaseTable("schedule_target")} target
                 WHERE target.schedule_id = schedule.id
                   AND target.relay_id = ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${databaseTable("schedule_target")} target
                 WHERE target.schedule_id = schedule.id
                   AND target.relay_id <> ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${databaseTable("schedule_tag")} tag
                 WHERE tag.schedule_id = schedule.id
              )`,
          [systemOwner, now, now, id, id]
        )
        // One that keeps other targets stops naming this Relay's in its
        // steps, which may name only selected targets.
        const kept = yield* transaction.queryRows<
          RowDataPacket & { action_config: unknown; id: string }
        >(
          `SELECT action.id, action.action_config
             FROM ${databaseTable("schedule_action")} action
             JOIN ${databaseTable("schedule")} schedule
               ON schedule.id = action.schedule_id
            WHERE schedule.deleted_at IS NULL
              AND EXISTS (
                SELECT 1 FROM ${databaseTable("schedule_target")} target
                 WHERE target.schedule_id = schedule.id
                   AND target.relay_id = ?
              )
            FOR UPDATE`,
          [id]
        )
        for (const row of kept) {
          const action = scheduleActionSchema.parse(
            typeof row.action_config === "string"
              ? JSON.parse(row.action_config)
              : row.action_config
          )
          const scoped = scheduleActionWithoutTargets(action, (key) =>
            key.startsWith(`${id}:`)
          )
          if (JSON.stringify(scoped) !== JSON.stringify(action))
            yield* transaction.execute(
              `UPDATE ${databaseTable("schedule_action")}
                  SET action_config = ? WHERE id = ?`,
              [JSON.stringify(scoped), row.id]
            )
        }
        const resources = yield* transaction.queryRows<
          RowDataPacket & { id: string }
        >(`SELECT id FROM (${resourceDirectorySql()}) r WHERE relayId=?`, [id])
        const removedIds: [string, ...Array<string>] = [
          id,
          ...resources.map((r) => r.id),
        ]
        const changed = yield* removePolicyReferences(transaction, removedIds)
        yield* removeUptime(transaction, removedIds)
        yield* forgetRelayRegistryLogins(transaction, id)
        // Only when its workspace is read-only (`requireEmptyVariableScope`).
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("shared_variable")}
            WHERE scope_kind = 'relay' AND scope_id = ?`,
          [id]
        )
        // Its instances leave their groups with it.
        yield* removeRelayFromInstanceGroups(transaction, id)
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("tag_member")} WHERE subject_id=?`,
          [id]
        )
        const [owned] = yield* transaction.queryRows<
          RowDataPacket & { workspace_id: string }
        >(`SELECT workspace_id FROM ${databaseTable("relay")} WHERE id = ?`, [
          id,
        ])
        // Whose the backups and history kept under its ID are
        // (`requireMayReturn`).
        yield* transaction.execute(
          `REPLACE INTO ${databaseTable("removed_relay")}
             (id, fingerprint, workspace_id, removed_at)
           SELECT id, fingerprint, workspace_id, ?
             FROM ${databaseTable("relay")} WHERE id = ?`,
          [now, id]
        )
        const result = yield* transaction.execute(
          `DELETE FROM ${databaseTable("relay")} WHERE id = ?`,
          [id]
        )
        if (result.affectedRows !== 1) {
          return yield* Effect.fail(new Error("Relay not found"))
        }
        // One over its limit may be back under it.
        const touched = owned
          ? yield* settleWorkspace(transaction, owned.workspace_id)
          : null
        return { changed, touched }
      })
    )
    const { changed, touched } = yield* remove.pipe(retryDeadlocks)
    if (changed) publishPolicyChange()
    if (touched?.people.length)
      yield* Effect.promise(() =>
        publishResourceAccessChange(touched.people, touched.relayIds)
      )
  }
)

export async function deletePersistedRelay(id: string): Promise<void> {
  await runAppEffect(
    "relay.checkVariables",
    requireEmptyVariableScope("relay", id)
  )
  const { relayBrowserAuthorizationConnected } =
    await import("@/lib/relay-connection")
  const supportsRevisionDelivery = relayBrowserAuthorizationConnected(id)
  const [retireResult] = await databasePool.execute<
    import("mysql2/promise").ResultSetHeader
  >(
    `UPDATE ${databaseTable("relay")}
        SET enabled = FALSE, issuer_generation = issuer_generation + 1,
            updated_at = ?
      WHERE id = ?`,
    [Date.now(), id]
  )
  if (retireResult.affectedRows !== 1) throw new Error("Relay not found")
  const [retired] = await databasePool.query<
    Array<{ issuer_generation: string } & RowDataPacket>
  >(
    `SELECT CAST(issuer_generation AS CHAR) AS issuer_generation
       FROM ${databaseTable("relay")} WHERE id = ? LIMIT 1`,
    [id]
  )
  const generationRow = retired[0]
  if (!generationRow) throw new Error("Relay not found")
  if (supportsRevisionDelivery) {
    const minimumGeneration = Number(generationRow.issuer_generation)
    if (!Number.isSafeInteger(minimumGeneration)) {
      throw new Error(
        "Relay issuer generation is outside the safe integer range"
      )
    }
    const { reviseRelayIssuerGenerationNow } =
      await import("@/lib/authorization-delivery")
    if (!(await reviseRelayIssuerGenerationNow(id, minimumGeneration))) {
      throw new Error(
        "Relay did not acknowledge browser issuer retirement; it was paused and was not deleted"
      )
    }
  }
  await runAppEffect("relay.deletePersisted", deletePersistedRelayEffect(id))
  const { closeRelayConnection } = await import("@/lib/relay-connection")
  closeRelayConnection(id)
  publishRelayCollectionChange(id)
}

export async function checkPersistedRelay(id: string): Promise<PersistedRelay> {
  const checked = await inspectPersistedRelay(id)
  if (checked.enabled) publishRelayHealthChange(id)
  return checked
}

export async function inspectPersistedRelay(
  id: string
): Promise<PersistedRelay> {
  const relay = (await listPersistedRelays()).find((item) => item.id === id)
  if (!relay) throw new Error("Relay not found")
  if (!relay.enabled) return relay

  let error: string | null = null
  await Effect.runPromise(
    registryOperation(async () => {
      const { relayRpc } = await import("@/lib/relay-connection")
      const snapshot = relaySnapshotSchema.parse(
        await relayRpc(relay, "relay.snapshot", {}, 5_000)
      )
      const now = Date.now()
      await databasePool.execute(
        `UPDATE ${databaseTable("relay")}
          SET last_connected_at = ?, last_error = NULL,
              managed_ember_count = ?, node_arch = ?,
              node_platform = ?, updated_at = ?
        WHERE id = ?`,
        [
          now,
          snapshot.instances.filter((instance) => instance.managedByRelay)
            .length,
          snapshot.node.arch,
          snapshot.node.platform,
          now,
          id,
        ]
      )
    }).pipe(
      Effect.catch((cause) => {
        error = cause instanceof Error ? cause.message : "Could not reach Relay"
        return registryOperation(() =>
          databasePool.execute(
            `UPDATE ${databaseTable("relay")}
                SET last_error = ?, updated_at = ?
              WHERE id = ?`,
            [(error ?? "Could not reach Relay").slice(0, 512), Date.now(), id]
          )
        ).pipe(Effect.asVoid)
      })
    )
  )
  const checked = (await listPersistedRelays()).find((item) => item.id === id)
  if (!checked) throw new Error("Relay not found")
  return checked
}

/**
 * Tells everyone in a Relay's workspace that Hearth has it now: open pages
 * otherwise hear only of the Relays they already knew.
 */
export function publishPairedRelay(relayId: string): void {
  // Not waited on: it's paired whether or not they hear at once.
  forkPromise(async () => {
    const [members] = await databasePool.query<
      Array<RowDataPacket & { user_id: string }>
    >(
      `SELECT member.user_id FROM ${databaseTable("relay")} relay
         JOIN ${databaseTable("workspace_member")} member
           ON member.workspace_id = relay.workspace_id
          AND member.state = 'active'
        WHERE relay.id = ?`,
      [relayId]
    )
    publishRelayCollectionChange(
      relayId,
      members.map((member) => member.user_id)
    )
  })
}

function publishRelayCollectionChange(
  relayId: string,
  userIds: Array<string> = []
): void {
  publishRealtimeChange({
    relayId,
    type: "relay.metadata",
    ...(userIds.length > 0 ? { userIds: [...new Set(userIds)] } : {}),
  })
}

function publishRelayHealthChange(relayId: string): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { relayId },
    topics: ["relay-health"],
    type: "hearth.invalidate",
  })
}

export async function resolveDefaultRelay(): Promise<PersistedRelay | null> {
  return runAppEffect("relays.resolveDefault", resolveDefaultRelayEffect())
}

export const resolveDefaultRelayEffect = Effect.fn("relays.resolveDefault")(
  function* () {
    return (
      (yield* listPersistedRelaysEffect()).find((item) => item.enabled) ?? null
    )
  }
)

export function loadRelayCredentials(
  id: string
): Promise<RelayConnectionCredentials> {
  return runAppEffect("relays.credentials", loadRelayCredentialsEffect(id))
}

/**
 * What Hearth connects to a Relay with: its credentials, its name for the
 * Relay, and whether it sends its installation ID (`send_installation_id`),
 * which a Relay with none saves as its own.
 */
export type RelayConnectionCredentials = RelayCredentials &
  RelayControlPolicy & {
    /**
     * Its public-key fingerprint. A Relay not yet updated to instance IDs
     * still names itself by it; Hearth accepts that only so it can update it.
     */
    relayFingerprint: string | null
    relayName: string
    sendInstallationId: boolean
  }

export const loadRelayCredentialsEffect = Effect.fn("relays.credentials")(
  function* (id: string) {
    const database = yield* Database
    const rows = yield* database.queryRows<RelayRow>(
      "relay_credentials",
      `SELECT id, fingerprint, name, hostname, port, use_tls, browser_origin,
              client_id, client_role, client_actions, issuer_generation, enabled,
              last_connected_at, last_error, managed_ember_count,
              node_arch, node_platform, node_version, control_dial, control_fallback, control_routes, uptime_checks, uptime_pool,
              relay_public_key, relay_ca_certificate,
              client_public_key, client_private_key_ciphertext,
              send_installation_id
         FROM ${databaseTable("relay")} WHERE id = ? LIMIT 1`,
      [id]
    )
    const row = rows[0]
    if (!row) {
      return yield* Effect.fail(
        ResourceNotFoundError.make({
          resource: "relay",
          message: "Relay credentials not found",
        })
      )
    }
    return {
      ...(yield* decryptRelayCredentialsEffect(encryptedRelayCredentials(row))),
      controlDial: row.control_dial,
      controlFallback: Boolean(row.control_fallback),
      controlRoutes: savedControlRoutes(row),
      relayFingerprint: row.fingerprint,
      relayName: row.name,
      sendInstallationId: Boolean(row.send_installation_id),
    } satisfies RelayConnectionCredentials
  }
)

const decryptRelayCredentialsEffect = Effect.fn("relays.credentials.decrypt")(
  function* (credentials: EncryptedRelayCredentials) {
    const database = yield* Database
    const decrypted = yield* Effect.try({
      try: () => decryptPrivateKey(credentials.clientPrivateKeyCiphertext),
      catch: (cause) =>
        CredentialError.make({ operation: "decrypt_relay_private_key", cause }),
    })
    if (decrypted.needsRotation) {
      const rotated = yield* Effect.try({
        try: () => encryptPrivateKey(decrypted.plaintext),
        catch: (cause) =>
          CredentialError.make({
            operation: "rotate_relay_private_key",
            cause,
          }),
      })
      const now = yield* Clock.currentTimeMillis
      yield* database.execute(
        "rotate_relay_private_key",
        `UPDATE ${databaseTable("relay")}
          SET client_private_key_ciphertext = ?, updated_at = ?
        WHERE id = ? AND client_private_key_ciphertext = ?`,
        [
          rotated,
          now,
          credentials.relayId,
          credentials.clientPrivateKeyCiphertext,
        ]
      )
    }
    return {
      caCertificatePem: credentials.caCertificatePem,
      clientId: credentials.clientId,
      clientPrivateKeyPem: decrypted.plaintext,
      clientPublicKeyPem: credentials.clientPublicKeyPem,
      relayPublicKeyPem: credentials.relayPublicKeyPem,
    } satisfies RelayCredentials
  }
)

function encryptedRelayCredentials(row: RelayRow): EncryptedRelayCredentials {
  return {
    caCertificatePem: row.relay_ca_certificate,
    clientId: row.client_id,
    clientPrivateKeyCiphertext: row.client_private_key_ciphertext,
    clientPublicKeyPem: row.client_public_key,
    relayId: row.id,
    relayPublicKeyPem: row.relay_public_key,
  }
}

function decodePairingUri(value: string) {
  const url = new URL(value.trim())
  if (
    url.protocol !== "kiln-relay:" ||
    url.hostname !== "pair" ||
    url.pathname !== "/v1"
  ) {
    throw new Error("Enter a valid Kiln Relay pairing URI")
  }
  const payload = url.searchParams.get("payload")
  if (!payload || payload.length > 32_768) {
    throw new Error("Relay pairing URI payload is missing or too large")
  }
  return pairingEnvelopeSchema.parse(
    JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown
  )
}

export async function postPairingRequest(
  url: URL,
  caCertificatePem: string | null,
  body: RelayPairingRequestContract,
  // Resolves the Relay's name, for a caller that limits where it may be.
  lookup?: LookupFunction
): Promise<unknown> {
  const encoded = Buffer.from(JSON.stringify(body))
  const request = url.protocol === "https:" ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const fail = (cause: unknown) => {
      reject(
        mapPairingTransportError(cause) ??
          unreachablePairingError(cause, url) ??
          cause
      )
    }
    const outgoing = request(
      url,
      {
        ca: caCertificatePem ?? undefined,
        ...(lookup && { lookup }),
        headers: {
          Accept: "application/json",
          "Content-Length": encoded.length,
          "Content-Type": "application/json",
        },
        method: "POST",
        rejectUnauthorized: url.protocol === "https:",
        signal: AbortSignal.timeout(10_000),
      },
      (response) => {
        const chunks: Array<Buffer> = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > 256 * 1024)
            response.destroy(new Error("Pairing response is too large"))
          else chunks.push(chunk)
        })
        response.once("error", fail)
        response.once("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          const statusCode = response.statusCode ?? 0
          const edgeError = mapPairingHttpResponse(statusCode, text)
          if (edgeError) {
            reject(edgeError)
            return
          }
          Result.try(() => {
            const payload = JSON.parse(text) as unknown
            if (statusCode !== 201) {
              const message = z.object({ error: z.string() }).safeParse(payload)
              throw new Error(
                message.success
                  ? message.data.error
                  : `Relay pairing failed with HTTP ${statusCode}`
              )
            }
            return payload
          }).pipe(Result.match({ onFailure: reject, onSuccess: resolve }))
        })
      }
    )
    outgoing.once("error", fail)
    outgoing.end(encoded)
  })
}

async function getBootstrapDiscovery(url: URL): Promise<{
  payload: unknown
  tlsFingerprint: string
}> {
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(
      url,
      {
        method: "GET",
        rejectUnauthorized: false,
        signal: AbortSignal.timeout(10_000),
      },
      (response) => {
        if (!(response.socket instanceof TLSSocket)) {
          response.destroy(new Error("Relay bootstrap did not use TLS"))
          return
        }
        const fingerprint = response.socket.getPeerCertificate().fingerprint256
        if (!fingerprint) {
          response.destroy(new Error("Relay TLS certificate is unavailable"))
          return
        }
        const chunks: Array<Buffer> = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > 256 * 1024) {
            response.destroy(new Error("Relay bootstrap response is too large"))
          } else {
            chunks.push(chunk)
          }
        })
        response.once("error", reject)
        response.once("end", () => {
          Result.try(() => {
            if (response.statusCode !== 200) {
              throw new Error(
                `Relay automatic pairing returned HTTP ${response.statusCode}`
              )
            }
            return {
              payload: JSON.parse(
                Buffer.concat(chunks).toString("utf8")
              ) as unknown,
              tlsFingerprint: fingerprint,
            }
          }).pipe(Result.match({ onFailure: reject, onSuccess: resolve }))
        })
      }
    )
    outgoing.once("error", reject)
    outgoing.end()
  })
}

function registryOperation<A>(
  run: () => Promise<A>
): Effect.Effect<A, unknown> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => cause,
  })
}

export function verifyPairingResponse(
  envelope: Pick<
    z.infer<typeof pairingEnvelopeSchema>,
    "relayFingerprint" | "relayPublicKeyPem"
  >,
  nonce: string,
  response: RelayPairingResponseContract
): void {
  if (
    response.nonce !== nonce ||
    response.expiresAt <= Date.now() ||
    response.relayFingerprint !== envelope.relayFingerprint ||
    response.relayPublicKeyPem !== envelope.relayPublicKeyPem
  ) {
    throw new Error("Relay pairing response did not match the invitation")
  }
  if (
    !verify(
      null,
      Buffer.from(relayPairingResponseTranscript(response)),
      envelope.relayPublicKeyPem,
      Buffer.from(response.signature, "base64url")
    )
  ) {
    throw new Error("Relay pairing response signature is invalid")
  }
}

function savedControlRoutes(row: RelayMetadataRow) {
  if (row.control_routes == null) return defaultRoutes(row.control_dial)
  return relayRoutesSchema.parse(
    typeof row.control_routes === "string"
      ? JSON.parse(row.control_routes)
      : row.control_routes
  )
}

function toPersistedRelay(row: RelayRow | DirectoryRow): PersistedRelay {
  return {
    actions: z
      .array(z.string())
      .parse(
        typeof row.client_actions === "string"
          ? JSON.parse(row.client_actions)
          : row.client_actions
      ),
    browserOrigin: row.browser_origin,
    clientId: row.client_id,
    controlDial: row.control_dial,
    controlFallback: Boolean(row.control_fallback),
    controlRoutes: savedControlRoutes(row),
    createdAt: new Date(row.created_at).toISOString(),
    createdBy: row.created_by,
    enabled: Boolean(row.enabled),
    fingerprint: row.fingerprint,
    hostname: row.hostname,
    id: row.id,
    issuerGeneration: Number(row.issuer_generation),
    lastConnectedAt:
      row.last_connected_at === null
        ? null
        : new Date(row.last_connected_at).toISOString(),
    lastError: row.last_error,
    managedEmberCount:
      row.managed_ember_count === null ? null : Number(row.managed_ember_count),
    managedTls:
      "managed_tls" in row
        ? Boolean(row.managed_tls)
        : row.relay_ca_certificate !== null,
    name: row.name,
    nodeArch: row.node_arch,
    nodePlatform: row.node_platform,
    nodeVersion: row.node_version,
    paired: true,
    port: Number(row.port),
    role: row.client_role,
    uptimeChecks: Boolean(row.uptime_checks),
    uptimePool: Boolean(row.uptime_pool),
    useTls: Boolean(row.use_tls),
  }
}

/**
 * The Relay to send a person's change to: one that exists and isn't
 * paused. A missing one fails with `missing`, a paused one with
 * `relay_paused`.
 */
export async function activeRelay(
  id: string,
  missing: () => Error = () =>
    ResourceNotFoundError.make({
      message: "Relay not found",
      resource: "relay",
    })
): Promise<PersistedRelay> {
  const relay = await loadPersistedRelay(id)
  if (!relay) throw missing()
  if (!relay.enabled) throw relayPausedError()
  return relay
}

const requiredPersistedRelay = (id: string) => activeRelay(id)

export function publicKeyFingerprint(publicKeyPem: string): string {
  return createHash("sha256")
    .update(
      createPublicKey(publicKeyPem).export({ format: "der", type: "spki" })
    )
    .digest("base64url")
}

function effectivePort(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80
}

function formatHost(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[")
    ? `[${hostname}]`
    : hostname
}

export function encryptPrivateKey(privateKey: string): string {
  return encryptWithKeyring(
    privateKey,
    betterAuthSecrets(),
    RELAY_PRIVATE_KEY_PURPOSE
  )
}

export function decryptPrivateKey(value: string) {
  return decryptWithKeyring(
    value,
    betterAuthSecrets(),
    RELAY_PRIVATE_KEY_PURPOSE
  )
}

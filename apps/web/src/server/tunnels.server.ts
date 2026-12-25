import { tagIds } from "@/lib/tags"
import { InvalidRequestError, StateConflictError } from "@/effect/errors"
import { createHash, X509Certificate } from "node:crypto"

import {
  appTailscaleMember,
  brickSourceSchema,
  databaseTailscaleMember,
  instanceTailscaleMember,
  MAXIMUM_TUNNEL_BINDINGS,
  permissionRelayReach,
  relayIdSchema,
  relayInstanceNameSchema,
  relaySnapshotSchema,
  relayTailscaleDomainSchema,
  tunnelIdSchema,
  tunnelSchema,
  tunnelsSchema,
  relayTailscaleSubdomainSchema,
  tailscaleMemberIdSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import {
  gatewayPlacementsEffect,
  observeGatewaysEffect,
  pendingGatewayDnsEffect,
  reconcileGatewaysEffect,
  requestTunnelCleanupEffect,
} from "@/effect/tunnel-gateways"
import {
  createTailscaleNodeAuthKeyEffect,
  inspectTailscaleControlPlaneEffect,
  removeTailscaleControlPlaneDeviceEffect,
  syncTailscaleControlPlaneEffect,
  verifyTailscaleOAuthCredentialEffect,
} from "@/effect/tailscale-api"
import {
  createTunnelDefinitionEffect,
  loadTunnelCredentialEffect,
  loadTunnelDefinitionsEffect,
  recordTunnelSyncEffect,
  saveTunnelIntegrationEffect,
  tunnelRelaysEffect,
  saveTunnelDefinitionEffect,
  type TailscaleIntegration,
  type TunnelDefinition,
  type TailscaleOAuthCredential,
} from "@/effect/tunnels"
import { reserveInstanceId } from "@/lib/instance-ids.server"
import { requirePrivateSuffixes } from "@/lib/tunnel-certificates.server"
import { wakePollingWorker } from "@/lib/polling-worker"
import {
  approvalRequired,
  approveTunnelHttpsEffect,
  hearthRootEffect,
} from "@/effect/tunnel-https"
import { tunnelDomainConflictEffect } from "@/effect/domains"
import { recoverPromise } from "@/effect/promise"
import {
  addTunnelAliasEffect,
  generateTunnelNamesEffect,
  keepTunnelNamesOfEffect,
  listTunnelNamesEffect,
  loadTunnelNameEffect,
  removeTunnelAliasEffect,
  setGeneratedTunnelNamesEffect,
  type TunnelName,
} from "@/effect/tunnel-names"
import { listAppRecordsEffect, type AppRecord } from "@/effect/managed-apps"
import { listManagedDatabaseRecordsEffect } from "@/effect/managed-databases"
import { setPrimaryAddressEffect } from "@/effect/primary-addresses"
import { runAppEffect } from "@/effect/runtime"
import {
  hasPlatformPermission,
  isPlatformAdmin,
  listUserGrants,
  requireRelayPermission,
} from "@/lib/access-control"
import { effectiveScopePermissions } from "@/lib/resource-permissions"
import { accessPermissions, type AccessPermission } from "@/lib/permissions"
import { permissionsUnderStatus } from "@/lib/workspaces"
import {
  listGatewayRecordsEffect,
  requireTunnelManager,
} from "@/server/tunnel-access.server"
import {
  officialTunnelBrickSource,
  requiredTunnelBrick,
} from "@/server/tunnel-bricks.server"
import { invalidateRelayCache, relayCachePolicy } from "@/lib/relay-client"
import { relayConnectionFailing, relayRpc } from "@/lib/relay-connection"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { startTunnelDeletion } from "@/lib/tunnel-deletion.server"
import { writeTunnelDns } from "@/lib/tunnel-dns.server"
import { tailscaleMemberProblem } from "@/lib/tailscale-members"
import type { PersistedRelay } from "@/lib/relay-registry"
import {
  listPersistedRelays,
  loadPersistedRelay,
  listEnabledRelays,
} from "@/lib/relay-registry"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { domainCatalogKey } from "@/lib/dns-operations"
import { dnsKey } from "@/lib/dns-operations"
import { tunnelKey, tunnelSettingsKey } from "@/lib/tunnel-lanes"
import { exclusive } from "@/operations/lanes"
import { invalidateManagedDomainAddressesEffect } from "@/server/addresses.server"
import { operation, signedIn } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  applyGatewayPlanEffect,
  type DesiredGateway,
  type GatewayOperations,
} from "@/server/tunnel-orchestration"
import type { RelaySnapshot, Tunnel as Gateway } from "@workspace/contracts"

export async function readHearthRoot() {
  const certificate = await runAppEffect("tunnel.root", hearthRootEffect())
  if (!certificate) return null
  const root = new X509Certificate(certificate)
  const id = /^CN=Kiln Hearth ([a-f0-9]{12})$/u.exec(root.subject)?.[1]
  if (!id) throw new Error("Invalid Hearth root")
  return { certificate, id, fingerprint: root.fingerprint256 }
}

const stackBindingInputSchema = z.strictObject({
  httpsPort: z.number().int().min(1).max(65535).optional(),
  enabled: z.boolean().default(true),
  // Renames its generated name. One connecting without it is named from
  // what it's called (`generateTunnelNamesEffect`); one connected keeps its.
  label: relayTailscaleSubdomainSchema.optional(),
  // A game server or an App's service (see `tailscaleMemberIdSchema`).
  memberId: tailscaleMemberIdSchema,
  relayId: relayIdSchema,
})

const tailscaleClientSecretSchema = z.string().trim().min(20).max(512)

export const saveTunnelSchema = z.strictObject({
  bindings: z.array(stackBindingInputSchema).max(MAXIMUM_TUNNEL_BINDINGS),
  // Its TLDs, in order: the first is the one generated names are under.
  domains: z
    .array(relayTailscaleDomainSchema)
    .min(1)
    .max(16)
    .refine(
      (domains) => new Set(domains).size === domains.length,
      "List each TLD once"
    ),
  id: tunnelIdSchema,
  name: relayInstanceNameSchema,
})

const newTunnel = z.strictObject({
  tagIds: tagIds.optional(),
  // The Brick its gateways run: one of Kiln's own tunnel Bricks.
  brick: brickSourceSchema,
  clientId: z.string().trim().min(1).max(120),
  clientSecret: tailscaleClientSecretSchema,
  domains: z
    .array(relayTailscaleDomainSchema)
    .min(1)
    .max(16)
    .refine(
      (domains) => new Set(domains).size === domains.length,
      "List each TLD once"
    ),
  name: relayInstanceNameSchema,
  tag: z
    .string()
    .trim()
    .transform((value) => (value.startsWith("tag:") ? value : `tag:${value}`))
    .pipe(z.string().regex(/^tag:[a-zA-Z0-9][a-zA-Z0-9-]*$/u)),
})

export const createTunnelSchema = z.union([
  newTunnel,
  newTunnel
    .omit({ clientId: true, clientSecret: true, tag: true })
    .extend({ reuseFrom: tunnelIdSchema }),
])

export const removeTunnelSchema = z.strictObject({
  id: tunnelIdSchema,
})

export const configureTailscaleIntegrationSchema = z.strictObject({
  clientId: z.string().trim().min(1).max(120),
  clientSecret: tailscaleClientSecretSchema.optional(),
  domains: z
    .array(relayTailscaleDomainSchema)
    .min(1)
    .max(16)
    .refine(
      (domains) => new Set(domains).size === domains.length,
      "List each TLD once"
    ),
  id: tunnelIdSchema,
  // The TLDs it had, which stop pointing at it.
  previousDomains: z.array(relayTailscaleDomainSchema).max(16),
  tag: z
    .string()
    .trim()
    .transform((value) => (value.startsWith("tag:") ? value : `tag:${value}`))
    .pipe(z.string().regex(/^tag:[a-zA-Z0-9][a-zA-Z0-9-]*$/u)),
})

export const previewTailscaleIntegrationSchema =
  configureTailscaleIntegrationSchema
    .omit({ previousDomains: true })
    .extend({ clientSecret: tailscaleClientSecretSchema })

export const syncTailscaleIntegrationSchema = z.strictObject({
  id: tunnelIdSchema,
})

export interface GatewayOverview extends Gateway {
  relayId: string
  relayName: string
}

/** One of a connected member's names in its tunnel. */
export type TunnelMemberName = Omit<TunnelName, "tunnelId">

export interface TunnelOverview {
  /**
   * What the viewer may do: change the tunnel and connect to it, and on
   * each gateway, by its ID, what every kind of instance has.
   */
  access: {
    /** Settings, deletion, aliases and primary addresses remain admin-only. */
    configure: boolean
    manage: boolean
    gateways: Record<string, ReadonlyArray<AccessPermission>>
  }
  /** Everything it connects, each through the gateway on its Relay. */
  bindings: Array<{
    httpsPort?: number
    address: string
    enabled: boolean
    /** Its generated name's label, under the tunnel's first TLD. */
    label: string
    memberId: string
    relayId: string
    relayName: string
  }>
  /** The Brick its gateways run, by source; none for Kiln's `tailscale`. */
  brickSource: string | null
  cleanup: TunnelDefinition["cleanup"]
  domains: Array<string>
  httpsApproved: boolean | null
  /** Its part on each Relay something it connects is on. */
  gateways: Array<GatewayOverview>
  id: string
  integration: TailscaleIntegration | null
  name: string
  /**
   * Its gateways still due the latest DNS, by ID, with why the last try
   * failed; the DNS worker tries again.
   */
  dnsPending: Record<string, string | null>
  /** Every name of everything it connects, generated ones first. */
  names: Array<TunnelMemberName>
  ownerId: string | null
}

export interface TunnelsResult {
  tunnels: Array<TunnelOverview>
  unavailableRelays: Array<{
    id: string
    message: string
    name: string
  }>
}

// Reading it, and what every kind of instance has, as its pages check them.
export const gatewayPermissions: ReadonlyArray<AccessPermission> = [
  "instance.read",
  ...accessPermissions.filter(
    (permission) => permissionRelayReach(permission).length > 0
  ),
]

export function requireTunnelCreator(user: AuthenticatedUser) {
  if (!hasPlatformPermission(user, "platform.tunnels.create")) {
    throw new Error(
      "Only platform administrators and Relay Creators can create tunnels"
    )
  }
  return user
}

export const createTunnelOperation = operation<
  z.infer<typeof createTunnelSchema> & { id: string }
>()({
  name: "tunnel.create",
  doing: "Creating this tunnel",
  authorize: ({ user }) =>
    signedIn(user).pipe(
      Effect.flatMap((person) => Effect.try(() => requireTunnelCreator(person)))
    ),
  locks: ({ input }) => [
    exclusive(tunnelKey(input.id)),
    ...("reuseFrom" in input
      ? [
          exclusive(tunnelKey(input.reuseFrom)),
          exclusive(tunnelSettingsKey(input.reuseFrom)),
        ]
      : []),
    // It may add domains, checked against every other domain.
    exclusive(domainCatalogKey),
  ],
  run: ({ context: user, input }) =>
    promiseEffect(() => createTunnelHandler(user, input)),
  audit: ({ input }) => ({ id: input.id, kind: "tunnel" }),
})

async function createTunnelHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof createTunnelSchema> & { id: string }
) {
  if ("reuseFrom" in data && !isPlatformAdmin(user))
    throw new Error("Only administrators can reuse a Tailscale login")
  const definitions = await loadTunnelDefinitions()
  if ("reuseFrom" in data) {
    const source = definitions.find((t) => t.id === data.reuseFrom)
    if (!source || source.cleanup || source.ownerId !== user.id)
      throw new Error("Choose an active tunnel you own")
  }
  await requireUnusedDomains(
    definitions,
    data.id,
    data.domains,
    isPlatformAdmin(user)
  )
  // Checked now, so a tunnel never names a Brick it can't run.
  const { definition } = await requiredTunnelBrick(data.brick)
  const tags = definition.tags ?? []
  // Revalidate the stored client and tags together. No secret passes through
  // the form, and each tunnel keeps its own encrypted copy for rotation.
  const login =
    "reuseFrom" in data
      ? await loadTunnelCredential(data.reuseFrom)
      : { ...data, tags: [data.tag] }
  const verified = await runAppEffect(
    "tailscale.oauth.verify",
    verifyTailscaleOAuthCredentialEffect(
      login.clientId,
      login.clientSecret,
      login.tags
    )
  )
  await runAppEffect(
    "tunnel.create",
    createTunnelDefinitionEffect(
      {
        brickSource: data.brick,
        domains: data.domains,
        httpsApproved: isPlatformAdmin(user),
        id: data.id,
        name: data.name,
      },
      verified,
      login.clientSecret,
      user.id
    )
  )
  publishTailscaleChange()
  return { ...(await readTunnels(user)), tags }
}

export const configureTailscaleIntegrationOperation = operation<
  z.infer<typeof configureTailscaleIntegrationSchema>
>()({
  name: "tunnel.connect",
  doing: "Connecting this network to Tailscale",
  authorize: ({ user }) => tailscaleAdministrator(user),
  locks: ({ input }) => [
    exclusive(tunnelSettingsKey(input.id)),
    // It may add domains, checked against every other domain.
    exclusive(domainCatalogKey),
  ],
  run: ({ input }) =>
    promiseEffect(() => configureTailscaleIntegrationHandler(input)),
  audit: ({ input }) => ({ id: input.id, kind: "tunnel" }),
})

async function configureTailscaleIntegrationHandler(
  data: z.infer<typeof configureTailscaleIntegrationSchema>
) {
  const definitions = await loadTunnelDefinitions()
  const definition = definitions.find(({ id }) => id === data.id)
  if (!definition) throw new Error("Tunnel not found")
  // Its removal still needs the credentials it was set up with.
  if (definition.cleanup) {
    throw new Error("This tunnel is being removed")
  }
  const clientSecret =
    data.clientSecret ?? (await loadTunnelCredential(data.id)).clientSecret
  const verified = await runAppEffect(
    "tailscale.oauth.verify",
    verifyTailscaleOAuthCredentialEffect(data.clientId, clientSecret, [
      data.tag,
    ])
  )
  await runAppEffect(
    "tunnel.integration.save",
    saveTunnelIntegrationEffect(data.id, verified, clientSecret)
  )
  const credential = {
    ...verified,
    clientSecret,
  } satisfies TailscaleOAuthCredential
  const configured = await Effect.runPromise(
    promiseEffect(async () => {
      const result = await loadTunnels()
      requireCompleteGatewayList(result.unavailableRelays)
      const stack = result.tunnels.find(({ id }) => id === data.id)
      if (!stack) throw new Error("Tunnel not found")
      if (stack.domains.join(" ") !== data.domains.join(" ")) {
        throw new Error("The tunnel's TLDs changed before setup completed")
      }
      await synchronizeTailscaleControlPlane(credential, {
        ...stack,
        previousDomains: data.previousDomains,
      })
      const inspection = await inspectTailscaleControlPlane(
        credential,
        stack,
        data.previousDomains
      )
      return {
        inspection,
        result: await loadTunnels(),
      }
    }).pipe(Effect.tapError(recordTailscaleSyncFailure(data.id)))
  )
  publishTailscaleChange()
  return configured
}

export const syncTailscaleIntegrationOperation = operation<
  z.infer<typeof syncTailscaleIntegrationSchema>
>()({
  name: "tunnel.sync",
  doing: "Syncing this tunnel with Tailscale",
  authorize: ({ user }) => tailscaleAdministrator(user),
  locks: ({ input }) => [exclusive(tunnelSettingsKey(input.id))],
  run: ({ input }) =>
    promiseEffect(() => syncTailscaleIntegrationHandler(input)),
  audit: ({ input }) => ({ id: input.id, kind: "tunnel" }),
})

async function syncTailscaleIntegrationHandler(
  data: z.infer<typeof syncTailscaleIntegrationSchema>
) {
  const [credential, result] = await Promise.all([
    loadTunnelCredential(data.id),
    loadTunnels(),
  ])
  requireCompleteGatewayList(result.unavailableRelays)
  const stack = result.tunnels.find(({ id }) => id === data.id)
  if (!stack) throw new Error("Tunnel not found")
  // Its removal takes its nodes away; a sync would point DNS back at them.
  if (stack.cleanup) throw new Error("This tunnel is being removed")
  const synchronized = await Effect.runPromise(
    promiseEffect(async () => {
      await synchronizeTailscaleControlPlane(credential, stack)
      return loadTunnels()
    }).pipe(Effect.tapError(recordTailscaleSyncFailure(data.id)))
  )
  publishTailscaleChange()
  return synchronized
}

export const approveTunnelHttpsSchema = saveTunnelSchema.pick({
  id: true,
  domains: true,
})
export const approveTunnelHttpsOperation = operation<
  z.infer<typeof approveTunnelHttpsSchema>
>()({
  name: "tunnel.approveHttps",
  doing: "Approving private HTTPS",
  authorize: ({ user }) => tailscaleAdministrator(user),
  locks: ({ input }) => [
    exclusive(tunnelSettingsKey(input.id)),
    exclusive(domainCatalogKey),
  ],
  run: ({ input }) =>
    promiseEffect(async () => {
      const definitions = await loadTunnelDefinitions()
      const tunnel = definitions.find((t) => t.id === input.id)
      if (
        !tunnel ||
        tunnel.cleanup ||
        tunnel.domains.join(" ") !== input.domains.join(" ")
      )
        throw new StateConflictError({
          message:
            "Tunnel settings changed. Review the current TLDs before approving.",
        })
      requirePrivateSuffixes(tunnel.domains)
      await requireUnusedDomains(definitions, input.id, tunnel.domains, true)
      await runAppEffect(
        "tunnel.approveHttps",
        approveTunnelHttpsEffect(input.id)
      )
      wakePollingWorker("Domains.dns")
      publishTailscaleChange()
      return loadTunnels()
    }),
  audit: ({ input }) => ({ id: input.id, kind: "tunnel" }),
})

export const saveTunnelOperation = operation<
  z.infer<typeof saveTunnelSchema>
>()({
  name: "tunnel.save",
  doing: "Saving this tunnel",
  authorize: ({ user }) => tailscaleAdministrator(user),
  locks: ({ input }) => [
    exclusive(tunnelSettingsKey(input.id)),
    // It may add domains, checked against every other domain.
    exclusive(domainCatalogKey),
  ],
  run: ({ context: user, input }) =>
    promiseEffect(() => saveTunnelHandler(user.id, input)),
  audit: ({ input }) => ({ id: input.id, kind: "tunnel" }),
})

export const tunnelConnectionSchema = z.strictObject({
  httpsPort: stackBindingInputSchema.shape.httpsPort,
  domain: relayTailscaleDomainSchema.optional(),
  // Connecting, or disconnecting.
  connected: z.boolean(),
  // Renames its generated name as it connects; left out, one connecting is
  // named from what it's called, and one connected keeps its name.
  label: relayTailscaleSubdomainSchema.optional(),
  // A game server, an App's service or a database (`tailscaleMemberIdSchema`).
  memberId: tailscaleMemberIdSchema,
  // The Relay it runs on, where its gateway is or is made.
  relayId: relayIdSchema,
  tunnelId: tunnelIdSchema,
})

export const connectTunnelOperation = operation<
  z.infer<typeof tunnelConnectionSchema>
>()({
  name: "tunnel.connect",
  doing: "Connecting it to this tunnel",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) =>
        promiseEffect(() => requireTunnelConnection(person, input))
      )
    ),
  locks: ({ input }) => [exclusive(tunnelSettingsKey(input.tunnelId))],
  run: ({ context: user, input }) =>
    promiseEffect(() =>
      saveTunnelHandler(user.id, { connection: input, user })
    ),
  audit: ({ input }) => ({ id: input.tunnelId, kind: "tunnel" }),
})

// What changing a member's connections takes of the member itself, as a
// database connection does (`database-connections.server.ts`).
async function requireTunnelConnection(
  user: AuthenticatedUser,
  input: z.infer<typeof tunnelConnectionSchema>
) {
  await requireTunnelManager(user, input.tunnelId)
  const app = appTailscaleMember(input.memberId)
  const databaseId = databaseTailscaleMember(input.memberId)
  const instanceId = instanceTailscaleMember(input.memberId)
  await requireRelayPermission({
    ...(app
      ? { appId: app.appId, permission: "app.manage" }
      : databaseId
        ? { databaseId, permission: "database.network.write" }
        : {
            instanceId: instanceId ?? "",
            permission: "instance.network.write",
          }),
    relayId: input.relayId,
    user,
  })
}

function connectionChange(
  tunnel: TunnelDefinition,
  gateways: ReadonlyArray<GatewayOverview>,
  input: z.infer<typeof tunnelConnectionSchema>
): z.infer<typeof saveTunnelSchema> {
  const bindings = gateways.flatMap(({ relayId, bindings }) =>
    bindings.map(({ enabled, memberId, httpsPort }) => ({
      enabled,
      memberId,
      relayId,
      httpsPort,
    }))
  )
  // The permission was checked on the requested Relay, never on another
  // Relay where the member might actually be connected.
  if (
    bindings.some(
      ({ memberId, relayId }) =>
        memberId === input.memberId && relayId !== input.relayId
    )
  ) {
    throw new StateConflictError({
      message: "This member is connected on another Relay",
    })
  }
  if (input.domain && input.domain !== tunnel.domains[0])
    throw new InvalidRequestError({
      message:
        "Choose a name under ." +
        tunnel.domains[0] +
        ". For another TLD, add an alias under Connected in Hearth.",
    })
  const others = bindings.filter(({ memberId }) => memberId !== input.memberId)
  return {
    bindings: input.connected
      ? [
          ...others,
          {
            enabled: true,
            httpsPort: input.httpsPort,
            memberId: input.memberId,
            relayId: input.relayId,
            ...(input.label === undefined ? {} : { label: input.label }),
          },
        ]
      : others,
    domains: tunnel.domains,
    id: tunnel.id,
    name: tunnel.name,
  }
}

export const tunnelRenameSchema = z.strictObject({
  // Its own name's new label, under the tunnel's first TLD. Its aliases stay.
  label: relayTailscaleSubdomainSchema,
  // A game server, an App's service or a database (`tailscaleMemberIdSchema`).
  memberId: tailscaleMemberIdSchema,
  // The Relay it runs on, where whoever asks must hold the permission.
  relayId: relayIdSchema,
  tunnelId: tunnelIdSchema,
})

/**
 * Renames the name a member was given as it connected: that one name, and
 * nothing else of the tunnel. It takes `instance.tunnel.rename` on the
 * member itself.
 */
export const renameTunnelMemberOperation = operation<
  z.infer<typeof tunnelRenameSchema>
>()({
  name: "tunnel.rename",
  doing: "Renaming it in this tunnel",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) =>
        promiseEffect(() => {
          const app = appTailscaleMember(input.memberId)
          const databaseId = databaseTailscaleMember(input.memberId)
          return requireRelayPermission({
            ...(app
              ? { appId: app.appId }
              : databaseId
                ? { databaseId }
                : {
                    instanceId: instanceTailscaleMember(input.memberId) ?? "",
                  }),
            permission: "instance.tunnel.rename",
            relayId: input.relayId,
            user: person,
          })
        })
      )
    ),
  locks: ({ input }) => [exclusive(tunnelSettingsKey(input.tunnelId))],
  run: ({ context: user, input }) =>
    promiseEffect(() => renameTunnelMemberHandler(user, input)),
  audit: ({ input }) => ({ id: input.tunnelId, kind: "tunnel" }),
})

async function renameTunnelMemberHandler(
  user: AuthenticatedUser,
  input: z.infer<typeof tunnelRenameSchema>
) {
  const definition = (await loadTunnelDefinitions()).find(
    ({ id }) => id === input.tunnelId
  )
  if (!definition) throw new Error("Tunnel not found")
  // The permission was held on the Relay named, so that Relay's gateway is
  // asked whether it's the one connecting this member.
  const relay = await loadPersistedRelay(input.relayId)
  if (!relay?.enabled) throw new Error("Its Relay is unavailable")
  const read = await loadGateways([relay])
  requireCompleteGatewayList(read.unavailableRelays)
  if (
    !read.gateways.some(
      (gateway) =>
        gateway.tailnetId === input.tunnelId &&
        gateway.bindings.some(({ memberId }) => memberId === input.memberId)
    )
  ) {
    throw new Error("It isn't connected to this tunnel")
  }
  const domain = definition.domains[0]!
  const names = await runAppEffect(
    "tunnelNames.list",
    listTunnelNamesEffect([input.tunnelId])
  )
  // A name is unique in its tunnel. One of its own aliases becomes its
  // generated name.
  if (
    names.some(
      (name) =>
        name.memberId !== input.memberId &&
        name.label === input.label &&
        name.domain === domain
    )
  ) {
    throw new Error(`${input.label}.${domain} is already another member's name`)
  }
  await runAppEffect(
    "tunnelNames.rename",
    setGeneratedTunnelNamesEffect(input.tunnelId, [
      { domain, label: input.label, memberId: input.memberId },
    ])
  )
  await serveNames(input.tunnelId, user.id)
}

async function saveTunnelHandler(
  subject: string,
  change:
    | z.infer<typeof saveTunnelSchema>
    | {
        connection: z.infer<typeof tunnelConnectionSchema>
        user: AuthenticatedUser
      }
) {
  const id = "connection" in change ? change.connection.tunnelId : change.id
  const [fleet, definitions, placements] = await Promise.all([
    listPersistedRelays(),
    loadTunnelDefinitions(),
    "connection" in change
      ? runAppEffect("gateways.placements", gatewayPlacementsEffect())
      : [],
  ])
  const definition = definitions.find((candidate) => candidate.id === id)
  if (!definition) throw new StateConflictError({ message: "Tunnel not found" })
  const required = new Set(
    placements.filter((row) => row.tunnel_id === id).map((row) => row.relay_id)
  )
  if ("connection" in change) required.add(change.connection.relayId)
  const relays = fleet.filter(
    (relay) =>
      relay.enabled && (!("connection" in change) || required.has(relay.id))
  )
  const relayById = new Map(relays.map((relay) => [relay.id, relay]))
  for (const relayId of required) {
    if (relayById.has(relayId)) continue
    const paused = fleet.find((relay) => relay.id === relayId)
    throw new StateConflictError({
      message: paused
        ? `${paused.name} is paused. Resume it before changing this tunnel's connections.`
        : `This tunnel needs Relay ${relayId}, which is no longer available.`,
    })
  }
  const currentResult = await loadGateways(relays, { includeSnapshots: true })
  requireCompleteGatewayList(currentResult.unavailableRelays)
  const current = currentResult.gateways
  const currentForStack = current.filter((gateway) => gateway.tailnetId === id)
  const data =
    "connection" in change
      ? connectionChange(definition, currentForStack, change.connection)
      : change
  if (data.bindings.some((binding) => binding.httpsPort))
    requirePrivateSuffixes(data.domains)
  const firstDomain = data.domains[0]!
  const existingById = new Map(
    currentForStack.flatMap((g) =>
      g.bindings.map((b) => [b.memberId, b] as const)
    )
  )
  for (const binding of data.bindings) {
    if (binding.httpsPort && !appTailscaleMember(binding.memberId))
      throw new InvalidRequestError({
        message: "Private HTTPS needs an App service",
      })
    const existing = existingById.get(binding.memberId)
    if (
      binding.httpsPort &&
      !definition.httpsApproved &&
      (!existing ||
        ("connection" in change &&
          change.connection.memberId === binding.memberId &&
          change.connection.connected))
    )
      throw new InvalidRequestError({ message: approvalRequired })
    if (existing && existing.httpsPort !== binding.httpsPort)
      throw new StateConflictError({
        message: "Disconnect this service before changing its tunnel ports.",
      })
  }
  const duplicateMember = data.bindings.find(
    (binding, index, bindings) =>
      bindings.findIndex(
        (candidate) => candidate.memberId === binding.memberId
      ) !== index
  )
  if (duplicateMember) {
    throw new InvalidRequestError({
      message: "Something connects to a tunnel through one tunnel",
    })
  }
  const names = await runAppEffect(
    "tunnelNames.list",
    listTunnelNamesEffect([id])
  )

  // Its gateways follow what it connects: a Relay something connects on has
  // one, made as the first thing there connects, and one with nothing left
  // to connect goes, as its last member leaves or is deleted.
  const grouped = new Map<string, typeof data.bindings>()
  for (const binding of data.bindings) {
    const relayBindings = grouped.get(binding.relayId) ?? []
    relayBindings.push(binding)
    grouped.set(binding.relayId, relayBindings)
  }
  for (const relayId of grouped.keys()) {
    if (!relayById.has(relayId)) {
      throw new StateConflictError({
        message: "A Relay this tunnel would have a gateway on is unavailable",
      })
    }
  }
  if (definition.cleanup) {
    throw new StateConflictError({ message: "This tunnel is being removed" })
  }
  const currentRelayIds = new Set(currentForStack.map(({ relayId }) => relayId))
  // Legacy raw tunnels may overlap. Existing domains must not block
  // connects or withdrawals. Issuance checks the entire namespace again.
  const added = data.domains.filter(
    (domain) => !definition.domains.includes(domain)
  )
  if (added.length) await requireUnusedDomains(definitions, id, added, true)
  const [appRecords, databaseRecords] = await Promise.all([
    data.bindings.some((binding) => appTailscaleMember(binding.memberId))
      ? runAppEffect("tailscale.appMembers", listAppRecordsEffect())
      : [],
    data.bindings.some((binding) => databaseTailscaleMember(binding.memberId))
      ? runAppEffect(
          "tailscale.databaseMembers",
          listManagedDatabaseRecordsEffect()
        )
      : [],
  ])
  for (const binding of data.bindings) {
    const snapshot = currentResult.snapshots.get(binding.relayId)
    if (!snapshot) {
      throw new StateConflictError({
        message: "A Relay this tunnel would have a gateway on is unavailable",
      })
    }
    const problem = tailscaleMemberProblem(binding, {
      apps: appRecords,
      databases: databaseRecords,
      instances: snapshot.instances,
    })
    if (problem) throw new InvalidRequestError({ message: problem })
  }
  // Each member's generated name: as renamed, as it was, or, connecting,
  // made from what it's called.
  const kept = new Map(
    names
      .filter((name) => name.generated)
      .map((name) => [name.memberId, name.label])
  )
  const appNames = new Map(appRecords.map((app) => [app.appId, app.name]))
  const databaseNames = new Map(
    databaseRecords.map((database) => [database.databaseId, database.name])
  )
  const unnamed = data.bindings.flatMap((binding) => {
    if (binding.label !== undefined || kept.has(binding.memberId)) return []
    const app = appTailscaleMember(binding.memberId)
    if (app) {
      return [
        {
          fallback: `app-${app.appId.slice(0, 6)}`,
          memberId: binding.memberId,
          // An image or Dockerfile App's one service is `app`; a Compose
          // App's are named, and each is called after it.
          name: [
            appNames.get(app.appId) ?? "",
            app.service === "app" ? "" : app.service,
          ].join(" "),
        },
      ]
    }
    const databaseId = databaseTailscaleMember(binding.memberId)
    if (databaseId) {
      return [
        {
          fallback: `database-${databaseId.slice(0, 6)}`,
          memberId: binding.memberId,
          name: databaseNames.get(databaseId) ?? "",
        },
      ]
    }
    const instanceId = instanceTailscaleMember(binding.memberId) ?? ""
    return [
      {
        fallback: `game-server-${instanceId.slice(0, 6)}`,
        memberId: binding.memberId,
        name:
          currentResult.snapshots
            .get(binding.relayId)
            ?.instances.find((instance) => instance.id === instanceId)?.name ??
          "",
      },
    ]
  })
  const generated = await runAppEffect(
    "tunnelNames.generate",
    generateTunnelNamesEffect(
      id,
      firstDomain,
      unnamed,
      data.bindings.flatMap(({ label }) => (label === undefined ? [] : [label]))
    )
  )
  const labelOf = (memberId: string, label: string | undefined) =>
    label ?? kept.get(memberId) ?? generated.get(memberId)!
  // A name is unique in its tunnel, so each member's generated name under
  // the first TLD is checked before anything changes: no two members take
  // the same one, and none takes a name another member that stays has now,
  // even one that member is renamed from in the same save, as names change
  // one at a time. One of its own aliases becomes its generated name.
  const bound = new Set(data.bindings.map(({ memberId }) => memberId))
  const chosen = new Set<string>()
  for (const binding of data.bindings) {
    const label = labelOf(binding.memberId, binding.label)
    if (chosen.has(label)) {
      throw new InvalidRequestError({
        message: `${label}.${firstDomain} is chosen more than once`,
      })
    }
    chosen.add(label)
    const taken = names.find(
      (name) =>
        name.memberId !== binding.memberId &&
        bound.has(name.memberId) &&
        name.label === label &&
        name.domain === firstDomain
    )
    if (taken) {
      throw new StateConflictError({
        message: `${label}.${firstDomain} is already another member's name`,
      })
    }
  }

  const nextDefinition: TunnelDefinition = {
    ...definition,
    domains: data.domains,
    name: data.name,
  }
  // A Relay the tunnel has a gateway on keeps it; one it doesn't gets a
  // new gateway, with an ID of its own.
  const gatewayOn = new Map(
    currentForStack.map((gateway) => [gateway.relayId, gateway.id])
  )
  const desired = await Promise.all(
    [...grouped.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(async ([relayId, bindings]): Promise<DesiredGateway> => {
        const relay = relayById.get(relayId)
        if (!relay) {
          throw new StateConflictError({
            message:
              "A Relay this tunnel would have a gateway on is unavailable",
          })
        }
        return {
          bindings: bindings.map(({ enabled, memberId, httpsPort }) => ({
            ...(httpsPort && { httpsPort }),
            enabled,
            memberId,
          })),
          hostname: gatewayHostname(data.name, relay.name, relay.id),
          // The directory knows a gateway's Relay from the start.
          id:
            gatewayOn.get(relayId) ??
            (await reserveInstanceId("gateway", null, relayId)),
          relayId,
          relayName: relay.name,
        }
      })
  )
  const integrationCredential = definition?.integration
    ? await loadTunnelCredential(id)
    : null
  const newTargets = desired.filter(
    ({ relayId }) => !currentRelayIds.has(relayId)
  )
  // A new gateway logs in with a key Kiln makes with the tunnel's login.
  if (newTargets.length > 0 && !integrationCredential) {
    throw new StateConflictError({
      message: `Add a Tailscale login to ${definition.name} before connecting something on a Relay it has no gateway on`,
    })
  }
  // A new gateway runs the tunnel's Brick, one of Kiln's own.
  const brick =
    newTargets.length > 0
      ? await requiredTunnelBrick(
          definition.brickSource ?? (await officialTunnelBrickSource())
        )
      : undefined
  const desiredRelayIds = new Set(grouped.keys())
  const removed = currentForStack.filter(
    ({ relayId }) => !desiredRelayIds.has(relayId)
  )
  const reservedSubnets = new Set<string>()
  for (const row of placements) {
    if (!relayById.has(row.relay_id)) reservedSubnets.add(row.subnet)
  }
  for (const gateway of current) {
    if (gateway.tailnetId !== id) reservedSubnets.add(gateway.subnet)
  }
  const synchronized = await runAppEffect(
    "tailscale.gateway.save",
    applyGatewayPlanEffect({
      brick,
      authKeyForTarget: integrationCredential
        ? async (target) =>
            createTailscaleNodeAuthKey(integrationCredential, target.hostname)
        : undefined,
      current: currentForStack,
      desired,
      domains: data.domains,
      id,
      name: data.name,
      operations: gatewayOperations(
        // Where it's going and where it was, for DNS after a rollback too.
        { id, relayIds: [...desiredRelayIds, ...currentRelayIds] },
        relayById,
        subject,
        integrationCredential
          ? (gateway) =>
              removeTailscaleControlPlaneDevice(integrationCredential, gateway)
          : undefined
      ),
      reservedSubnets,
      beforeFinalize: async (gateways) => {
        if (integrationCredential && definition?.integration) {
          const integration = definition.integration
          await Effect.runPromise(
            promiseEffect(() =>
              synchronizeTailscaleControlPlane(
                integrationCredential,
                tailscaleOverviewForGateways(
                  nextDefinition,
                  gateways,
                  definition.domains
                )
              )
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  nextDefinition.integration = {
                    ...integration,
                    lastError: null,
                    lastSyncedAt: new Date().toISOString(),
                  }
                })
              ),
              Effect.catch((cause) =>
                promiseEffect(() =>
                  recordTailscaleSync(id, errorMessage(cause))
                ).pipe(
                  Effect.andThen(
                    promiseEffect(() =>
                      restoreTailscaleControlPlane(
                        integrationCredential,
                        definition,
                        currentForStack
                      )
                    )
                  ),
                  Effect.andThen(Effect.fail(cause))
                )
              )
            )
          )
        }
        await Effect.runPromise(
          promiseEffect(() =>
            saveTunnelDefinition(
              nextDefinition,
              subject,
              definition.domains.filter(
                (domain) => !nextDefinition.domains.includes(domain)
              )
            )
          ).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                const domainOwnerAfterConflict = yield* Effect.gen(
                  function* () {
                    if (integrationCredential && definition) {
                      yield* promiseEffect(() =>
                        restoreTailscaleControlPlane(
                          integrationCredential,
                          definition,
                          currentForStack
                        )
                      )
                    }
                    return integrationCredential &&
                      definition?.domains.join(" ") !==
                        nextDefinition.domains.join(" ")
                      ? yield* promiseEffect(() =>
                          reconcileTailscaleDomainAfterDefinitionFailure(
                            integrationCredential,
                            nextDefinition,
                            relays
                          )
                        )
                      : null
                  }
                ).pipe(
                  Effect.mapError(
                    (recoveryCause) =>
                      new Error(
                        `${errorMessage(cause)}. Tailscale DNS recovery also failed: ${errorMessage(recoveryCause)}`,
                        { cause: recoveryCause }
                      )
                  )
                )
                if (domainOwnerAfterConflict) {
                  return yield* Effect.fail(
                    new Error(
                      `A TLD of this tunnel is already used by ${domainOwnerAfterConflict.name}`,
                      { cause }
                    )
                  )
                }
                return yield* Effect.fail(cause)
              })
            )
          )
        )
      },
    })
  )

  const affectedRelayIds = [
    ...desiredRelayIds,
    ...removed.map(({ relayId }) => relayId),
  ]
  await invalidateRelaySnapshots(affectedRelayIds)
  await runAppEffect(
    "tailscale.cleanup.gateways.reconcile",
    reconcileGatewaysEffect(
      id,
      synchronized,
      removed.map(({ relayId }) => relayId)
    )
  )
  // Its members' names, now its gateways have them: each connected one's
  // generated name under its first TLD, as chosen, and no name of a member
  // that left or under a TLD it no longer has. Its DNS then serves them.
  await runAppEffect(
    "tunnelNames.save",
    Effect.gen(function* () {
      const members = data.bindings.map(({ memberId }) => memberId)
      // The names of members that left go first, so none is in the way of
      // a name that moves; names under a TLD it no longer has go last, once
      // generated ones moved off it, keeping their IDs and primaries.
      yield* keepTunnelNamesOfEffect(id, members, [
        ...new Set([...data.domains, ...definition.domains]),
      ])
      yield* setGeneratedTunnelNamesEffect(
        id,
        data.bindings.map(({ label, memberId }) => ({
          domain: firstDomain,
          label: labelOf(memberId, label),
          memberId,
        }))
      )
      yield* keepTunnelNamesOfEffect(id, members, data.domains)
    })
  )
  // Its gateways are made and saved; one that can't take its names now gets
  // them from the DNS worker.
  await recoverPromise(
    () => writeTunnelDns({ id, relayIds: [...desiredRelayIds] }, subject),
    () => undefined
  )
  publishTailscaleChange()
  if ("connection" in change) return readTunnels(change.user)
  return {
    tunnels: groupGateways(
      [
        ...current.filter((gateway) => gateway.tailnetId !== id),
        ...synchronized,
      ],
      replaceTunnelDefinition(definitions, nextDefinition),
      await runAppEffect(
        "tunnelNames.list",
        listTunnelNamesEffect(
          replaceTunnelDefinition(definitions, nextDefinition).map(
            (definition) => definition.id
          )
        )
      ),
      await runAppEffect("tunnelDns.pending", pendingGatewayDnsEffect())
    ),
    unavailableRelays: currentResult.unavailableRelays,
  }
}

/**
 * The tunnels with a gateway that connects nothing, as one does once the
 * last thing on its Relay is deleted.
 */
export async function tunnelsWithEmptyGateways(): Promise<Array<string>> {
  const { tunnels } = await loadTunnels()
  return tunnels
    .filter(
      (tunnel) =>
        !tunnel.cleanup &&
        tunnel.gateways.some(
          (gateway) =>
            !tunnel.bindings.some(({ relayId }) => relayId === gateway.relayId)
        )
    )
    .map(({ id }) => id)
}

/**
 * Saves a tunnel as it is, which takes away each gateway that connects
 * nothing. Run it holding the tunnel's `#settings`.
 */
export async function pruneEmptyGateways(tunnelId: string, subject: string) {
  const tunnel = (await loadTunnels()).tunnels.find(({ id }) => id === tunnelId)
  if (!tunnel || tunnel.cleanup) return
  const empty = tunnel.gateways.some(
    (gateway) =>
      !tunnel.bindings.some(({ relayId }) => relayId === gateway.relayId)
  )
  if (!empty) return
  await saveTunnelHandler(subject, {
    bindings: tunnel.bindings.map(
      ({ enabled, memberId, relayId, httpsPort }) => ({
        ...(httpsPort && { httpsPort }),
        enabled,
        memberId,
        relayId,
      })
    ),
    domains: tunnel.domains,
    id: tunnel.id,
    name: tunnel.name,
  })
}

export const tunnelAliasSchema = z.strictObject({
  domain: relayTailscaleDomainSchema,
  label: relayTailscaleSubdomainSchema,
  memberId: tailscaleMemberIdSchema,
  tunnelId: tunnelIdSchema,
})

export const addTunnelAliasOperation = operation<
  z.infer<typeof tunnelAliasSchema>
>()({
  name: "tunnel.alias.add",
  doing: "Giving this member another name",
  authorize: ({ user }) => tailscaleAdministrator(user),
  locks: ({ input }) => [exclusive(tunnelSettingsKey(input.tunnelId))],
  run: ({ context: user, input }) =>
    promiseEffect(() => addTunnelAliasHandler(user, input)),
  audit: ({ input }) => ({ id: input.tunnelId, kind: "tunnel" }),
})

async function addTunnelAliasHandler(
  user: AuthenticatedUser,
  input: z.infer<typeof tunnelAliasSchema>
) {
  const definition = (await loadTunnelDefinitions()).find(
    ({ id }) => id === input.tunnelId
  )
  if (!definition) throw new Error("Tunnel not found")
  if (!definition.domains.includes(input.domain)) {
    throw new Error(`.${input.domain} isn't one of this tunnel's TLDs`)
  }
  const names = await runAppEffect(
    "tunnelNames.list",
    listTunnelNamesEffect([input.tunnelId])
  )
  if (
    !names.some((name) => name.generated && name.memberId === input.memberId)
  ) {
    throw new Error("Connect it to this tunnel before giving it a name")
  }
  const existing = names.find(
    (name) => name.label === input.label && name.domain === input.domain
  )
  // The same alias again is a retry of one whose DNS failed: only that
  // runs again.
  if (
    existing &&
    (existing.generated || existing.memberId !== input.memberId)
  ) {
    throw new Error(`${input.label}.${input.domain} is already a name here`)
  }
  if (existing) {
    await rewriteTunnelNames(input.tunnelId, user.id)
    return loadTunnels()
  }
  await runAppEffect("tunnelNames.addAlias", addTunnelAliasEffect(input))
  await serveNames(input.tunnelId, user.id)
  return loadTunnels()
}

/**
 * Serves a tunnel's names after one changed. A gateway that can't take them
 * now, as one whose Relay is away, gets them from the DNS worker once it
 * can, so the change stands.
 */
async function serveNames(tunnelId: string, subject: string) {
  await rewriteTunnelNames(tunnelId, subject)
}

export const removeTunnelAliasSchema = z.strictObject({ id: z.uuid() })

export const removeTunnelAliasOperation = operation<
  z.infer<typeof removeTunnelAliasSchema> & { tunnelId: string }
>()({
  name: "tunnel.alias.remove",
  doing: "Taking away this name",
  authorize: ({ user }) => tailscaleAdministrator(user),
  locks: ({ input }) => [exclusive(tunnelSettingsKey(input.tunnelId))],
  run: ({ context: user, input }) =>
    promiseEffect(async () => {
      const name = await runAppEffect(
        "tunnelNames.load",
        loadTunnelNameEffect(input.id)
      )
      if (!name || name.tunnelId !== input.tunnelId) {
        throw new Error("That name is gone")
      }
      const removed = await runAppEffect(
        "tunnelNames.removeAlias",
        removeTunnelAliasEffect(input.id)
      )
      if (!removed)
        throw new Error("A generated name can be renamed, not removed")
      await serveNames(input.tunnelId, user.id)
      return loadTunnels()
    }),
  audit: ({ input }) => ({ id: input.tunnelId, kind: "tunnel" }),
})

export const primaryTunnelNameSchema = z.strictObject({ id: z.uuid() })

export const setPrimaryTunnelNameOperation = operation<
  z.infer<typeof primaryTunnelNameSchema> & { tunnelId: string }
>()({
  name: "tunnel.name.primary",
  doing: "Making this name its primary address",
  authorize: ({ input, user }) =>
    tailscaleAdministrator(user).pipe(
      Effect.flatMap(() => tunnelNameApp(input.id))
    ),
  // An App's primary address is also its deployments' to set, from the
  // Kiln file it follows, under its DNS: one at a time with those.
  locks: ({ context: app, input }) => [
    exclusive(tunnelSettingsKey(input.tunnelId)),
    ...(app
      ? [
          exclusive(
            dnsKey({
              relayId: app.relayId,
              resourceId: app.appId,
              resourceType: "app",
            })
          ),
        ]
      : []),
  ],
  run: ({ context: app, input }) =>
    promiseEffect(() => setPrimaryTunnelNameHandler(input.id, app)),
  audit: ({ input }) => ({ id: input.tunnelId, kind: "tunnel" }),
})

// The App a tunnel name is a service of, when it is one's.
const tunnelNameApp = Effect.fn("tunnelNames.app")(function* (id: string) {
  const name = yield* loadTunnelNameEffect(id)
  const app = name ? appTailscaleMember(name.memberId) : null
  if (!app) return null
  const records = yield* listAppRecordsEffect()
  return records.find((record) => record.appId === app.appId) ?? null
})

async function setPrimaryTunnelNameHandler(
  id: string,
  followed: AppRecord | null
) {
  const name = await runAppEffect("tunnelNames.load", loadTunnelNameEffect(id))
  if (!name) throw new Error("That name is gone")
  const app = appTailscaleMember(name.memberId)
  const instanceId = instanceTailscaleMember(name.memberId)
  const instance = app
    ? ({ id: app.appId, type: "app" } as const)
    : instanceId
      ? ({ id: instanceId, type: "instance" } as const)
      : null
  if (!instance) throw new Error("A database has no primary address")
  // An App's Kiln file may name its primary address, which is then the
  // file's to change.
  if (followed) {
    const { refusePrimaryHeldEffect } =
      await import("@/server/web-routes.server")
    await runAppEffect(
      "kilnFile.primary.held",
      refusePrimaryHeldEffect(followed)
    )
  }
  await runAppEffect(
    "primaryAddresses.set",
    setPrimaryAddressEffect(instance, { kind: "tunnel", ref: name.id })
  )
  // A game server shows and advertises it.
  if (instance.type === "instance") {
    await runAppEffect(
      "domains.addresses.invalidate",
      invalidateManagedDomainAddressesEffect
    )
  }
  publishTailscaleChange()
  return loadTunnels()
}

// Serves a tunnel's names as they are now, on every gateway it has.
async function rewriteTunnelNames(tunnelId: string, subject: string) {
  const relays = await runAppEffect(
    "tunnels.relays",
    tunnelRelaysEffect([tunnelId])
  )
  // A gateway that can't take them now gets them from the DNS worker.
  await recoverPromise(
    () =>
      writeTunnelDns(
        { id: tunnelId, relayIds: relays.get(tunnelId) ?? [] },
        subject
      ),
    () => undefined
  )
  // A game server whose primary was one of them shows another now.
  await runAppEffect(
    "domains.addresses.invalidate",
    invalidateManagedDomainAddressesEffect
  )
  publishTailscaleChange()
}

export const removeTunnelOperation = operation<
  z.infer<typeof removeTunnelSchema>
>()({
  name: "tunnel.remove",
  doing: "Removing this tunnel",
  authorize: ({ user }) => tailscaleAdministrator(user),
  locks: ({ input }) => [exclusive(tunnelKey(input.id))],
  run: ({ context: user, input }) =>
    promiseEffect(() => removeTunnelHandler(user, input)),
  audit: ({ input }) => ({ id: input.id, kind: "tunnel" }),
})

async function removeTunnelHandler(
  user: AuthenticatedUser,
  data: z.infer<typeof removeTunnelSchema>
) {
  const relays = await listEnabledRelays()
  const [current, definitions] = await Promise.all([
    loadGateways(relays),
    loadTunnelDefinitions(),
  ])
  const gateways = current.gateways.filter(
    (gateway) => gateway.tailnetId === data.id
  )
  const definition = definitions.find(({ id }) => id === data.id)
  if (!definition) throw new Error("Tunnel not found")
  await runAppEffect(
    "tailscale.cleanup.request",
    requestTunnelCleanupEffect(data.id, user.id, gateways).pipe(
      Effect.andThen(startTunnelDeletion(data.id, user.id))
    )
  )
  publishTailscaleChange()
  return loadTunnels()
}

function publishTailscaleChange(): void {
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["tailscale"],
    type: "hearth.invalidate",
  })
}

// For an operation's authorize: the signed-in platform administrator.
const tailscaleAdministrator = (user: AuthenticatedUser | null) =>
  signedIn(user).pipe(
    Effect.filterOrFail(
      isPlatformAdmin,
      () => new Error("Platform administrator access required")
    )
  )

export async function requireTailscaleAdministrator() {
  const user = await requireEligibleResourceUser()
  if (!isPlatformAdmin(user)) {
    throw new Error("Platform administrator access required")
  }
  return user
}

export async function loadTunnels(): Promise<TunnelsResult> {
  const relays = await listEnabledRelays()
  return loadTunnelsOn(relays)
}

async function loadTunnelsOn(
  relays: ReadonlyArray<PersistedRelay>
): Promise<TunnelsResult> {
  const [definitions, result] = await Promise.all([
    loadTunnelDefinitions(),
    loadGateways(relays),
  ])
  const definitionIds = new Set(definitions.map(({ id }) => id))
  const observed = result.gateways.filter((gateway) =>
    definitionIds.has(gateway.tailnetId)
  )
  if (observed.length > 0) {
    await Effect.runPromise(
      promiseEffect(() =>
        runAppEffect(
          "tailscale.cleanup.gateways.observe",
          observeGatewaysEffect(observed)
        )
      ).pipe(
        Effect.asVoid,
        Effect.catch((cause) =>
          Effect.sync(() =>
            console.warn(
              "[Kiln] Could not persist observed Tailscale gateways:",
              cause
            )
          )
        )
      )
    )
  }
  return {
    tunnels: groupGateways(
      result.gateways,
      definitions,
      await runAppEffect(
        "tunnelNames.list",
        listTunnelNamesEffect(definitions.map(({ id }) => id))
      ),
      await runAppEffect("tunnelDns.pending", pendingGatewayDnsEffect())
    ),
    unavailableRelays: result.unavailableRelays,
  }
}

// The connection manager retries failed dials in the background. Let an
// initial connection finish, but don't hold a page open for a reconnect.
// Operations that need a complete, fresh inventory still use loadTunnels.
async function listTunnelsOn(relays: ReadonlyArray<PersistedRelay>) {
  const ready: Array<PersistedRelay> = []
  const away: TunnelsResult["unavailableRelays"] = []
  for (const relay of relays) {
    if (relayConnectionFailing(relay.id)) {
      away.push({
        id: relay.id,
        name: relay.name,
        message: "Relay is reconnecting",
      })
    } else {
      ready.push(relay)
    }
  }
  const result = await loadTunnelsOn(ready)
  return {
    ...result,
    unavailableRelays: [...result.unavailableRelays, ...away],
  }
}

/**
 * The tunnels the viewer sees, and what they may do with each. A platform
 * administrator sees and changes them all, and the owner of one sees and
 * changes it. Anyone else sees a tunnel through a grant reaching a Relay one
 * of its gateways is on, with that gateway and what it connects there, as
 * `requireGatewayPermission` allows.
 */
export async function readTunnels(
  user: AuthenticatedUser
): Promise<TunnelsResult> {
  if (isPlatformAdmin(user)) {
    return listTunnelsOn(await listEnabledRelays())
  }
  const [grants, relays, gateways] = await Promise.all([
    listUserGrants(user.id),
    listEnabledRelays(),
    runAppEffect("gateways.list", listGatewayRecordsEffect()),
  ])
  const relayPermissions = (relayId: string) => {
    const held = effectiveScopePermissions(grants, {
      relayId,
      resourceId: relayId,
      resourceType: "relay",
    })
    return held.has("instance.read")
      ? gatewayPermissions.filter((permission) => held.has(permission))
      : null
  }
  // A tunnel owner can see its gateways even without a Relay-wide grant.
  // Check reach before dialing, then trim what each Relay actually reports.
  const owned = new Set(
    gateways
      .filter((gateway) => gateway.ownerId === user.id)
      .map(({ relayId }) => relayId)
  )
  const records = new Map(gateways.map((gateway) => [gateway.id, gateway]))
  const result = await listTunnelsOn(
    relays.filter(({ id }) => owned.has(id) || relayPermissions(id))
  )
  const tunnels = result.tunnels.flatMap((tunnel): Array<TunnelOverview> => {
    if (tunnel.ownerId === user.id) {
      // As `requireGatewayPermission` allows an owner, which a read-only
      // workspace leaves less, and anyone else on a gateway that's no longer
      // theirs.
      const allowed = Object.entries(tunnel.access.gateways).map(
        ([id, permissions]) => {
          const gateway = records.get(id)
          return [
            id,
            gateway && gateway.ownerId !== user.id
              ? (relayPermissions(gateway.relayId) ?? [])
              : permissionsUnderStatus(
                  [...permissions],
                  gateway?.workspaceStatus ?? "active"
                ),
          ]
        }
      )
      return [
        {
          ...tunnel,
          access: {
            ...tunnel.access,
            configure: false,
            gateways: Object.fromEntries(allowed),
          },
        },
      ]
    }
    const permissions: Record<string, ReadonlyArray<AccessPermission>> = {}
    for (const gateway of tunnel.gateways) {
      const held = relayPermissions(gateway.relayId)
      if (held) permissions[gateway.id] = held
    }
    const gateways = tunnel.gateways.filter(
      ({ id }) => permissions[id] !== undefined
    )
    if (gateways.length === 0) return []
    const relays = new Set(gateways.map(({ relayId }) => relayId))
    const bindings = tunnel.bindings.filter(({ relayId }) =>
      relays.has(relayId)
    )
    const members = new Set(bindings.map(({ memberId }) => memberId))
    return [
      {
        ...tunnel,
        access: { configure: false, gateways: permissions, manage: false },
        bindings,
        gateways,
        dnsPending: Object.fromEntries(
          Object.entries(tunnel.dnsPending).filter(
            ([id]) => permissions[id] !== undefined
          )
        ),
        // Its Tailscale login is for those who change the tunnel.
        integration: null,
        names: tunnel.names.filter(({ memberId }) => members.has(memberId)),
      },
    ]
  })
  // An unavailable Relay cannot report its own gateways.
  const known = new Set(gateways.map(({ relayId }) => relayId))
  return {
    tunnels,
    unavailableRelays: result.unavailableRelays.filter(({ id }) =>
      known.has(id)
    ),
  }
}

function groupGateways(
  gateways: ReadonlyArray<GatewayOverview>,
  definitions: ReadonlyArray<TunnelDefinition>,
  names: ReadonlyArray<TunnelName>,
  dnsPending: ReadonlyMap<string, string | null>
): Array<TunnelOverview> {
  // Each member's generated name in each tunnel, by both.
  const generated = new Map(
    names
      .filter((name) => name.generated)
      .map((name) => [`${name.tunnelId}:${name.memberId}`, name.label])
  )
  const grouped = new Map<string, TunnelOverview>()
  const namesOf = (tunnelId: string) =>
    names.flatMap(({ tunnelId: of, ...name }) =>
      of === tunnelId ? [name] : []
    )
  for (const definition of definitions) {
    grouped.set(definition.id, {
      ...definition,
      access: { configure: true, manage: true, gateways: {} },
      bindings: [],
      dnsPending: {},
      gateways: [],
      names: namesOf(definition.id),
    })
  }
  for (const gateway of gateways) {
    const stack = grouped.get(gateway.tailnetId) ?? {
      access: { configure: true, manage: true, gateways: {} },
      bindings: [],
      brickSource: null,
      cleanup: null,
      dnsPending: {},
      gateways: [],
      domains: gateway.domains,
      httpsApproved: null,
      id: gateway.tailnetId,
      integration: null,
      name: gateway.name,
      names: namesOf(gateway.tailnetId),
      ownerId: null,
    }
    stack.gateways.push(gateway)
    stack.access.gateways[gateway.id] = gatewayPermissions
    if (dnsPending.has(gateway.id)) {
      stack.dnsPending[gateway.id] = dnsPending.get(gateway.id) ?? null
    }
    stack.bindings.push(
      ...gateway.bindings.map((binding) => ({
        ...binding,
        label: generated.get(`${gateway.tailnetId}:${binding.memberId}`) ?? "",
        relayId: gateway.relayId,
        relayName: gateway.relayName,
      }))
    )
    grouped.set(gateway.tailnetId, stack)
  }
  return [...grouped.values()].sort((left, right) =>
    left.name.localeCompare(right.name)
  )
}

// Only changing bindings needs the game servers behind each gateway. A
// tunnel listing can succeed even when the Relay cannot build its snapshot.
async function loadGateways(
  relays: ReadonlyArray<PersistedRelay>,
  { includeSnapshots = false } = {}
): Promise<{
  gateways: Array<GatewayOverview>
  snapshots: Map<string, RelaySnapshot>
  unavailableRelays: TunnelsResult["unavailableRelays"]
}> {
  const results = await Effect.runPromise(
    Effect.forEach(
      relays,
      (relay) =>
        promiseEffect(async () => {
          const [snapshot, stacks] = await Promise.all([
            includeSnapshots
              ? relayRpc(relay, "relay.snapshot", {}, 5_000).then((value) =>
                  relaySnapshotSchema.parse(value)
                )
              : null,
            relayRpc(relay, "tunnel.list", {}, 5_000).then((value) =>
              tunnelsSchema.parse(value)
            ),
          ])
          return {
            gateways: stacks.map((stack) => ({
              ...stack,
              relayId: relay.id,
              relayName: relay.name,
            })),
            relayId: relay.id,
            snapshot,
            unavailableRelay: null,
          }
        }).pipe(
          Effect.catch((cause) =>
            Effect.succeed({
              gateways: [],
              relayId: relay.id,
              snapshot: null,
              unavailableRelay: {
                id: relay.id,
                message:
                  cause instanceof Error
                    ? cause.message
                    : "The Relay did not return its tunnels",
                name: relay.name,
              },
            })
          )
        ),
      { concurrency: "unbounded" }
    )
  )
  const snapshots = new Map<string, RelaySnapshot>()
  for (const result of results) {
    if (result.snapshot) snapshots.set(result.relayId, result.snapshot)
  }
  return {
    gateways: results.flatMap((result) => result.gateways),
    snapshots,
    unavailableRelays: results.flatMap((result) =>
      result.unavailableRelay ? [result.unavailableRelay] : []
    ),
  }
}

function gatewayOperations(
  network: { readonly id: string; readonly relayIds: ReadonlyArray<string> },
  relayById: ReadonlyMap<string, PersistedRelay>,
  subject: string,
  removeFromControlPlane?: (
    gateway: Pick<GatewayOverview, "hostname" | "subnet"> & {
      status: Pick<GatewayOverview["status"], "ipv4Address">
    }
  ) => Promise<void>
): GatewayOperations<GatewayOverview> {
  return {
    apply: async (target, input) => {
      const relay = relayById.get(target.relayId)
      if (!relay) throw new Error("The network's node is unavailable")
      const stack = tunnelSchema.parse(
        await relayRpc(relay, "tunnel.apply", input, 240_000, subject)
      )
      return {
        ...stack,
        relayId: target.relayId,
        relayName: target.relayName,
      }
    },
    remove: async (gateway, mode) => {
      const controlPlaneDeviceRemoved =
        mode === "commit" && Boolean(removeFromControlPlane)
      if (controlPlaneDeviceRemoved) {
        await removeFromControlPlane?.(gateway)
      }
      await removeGateway(
        gateway,
        relayById,
        mode,
        subject,
        controlPlaneDeviceRemoved
      )
    },
    // Found by its hostname, as it never reported an address.
    ...(removeFromControlPlane
      ? {
          discard: (target: DesiredGateway) =>
            removeFromControlPlane({
              hostname: target.hostname,
              status: { ipv4Address: null },
              subnet: "",
            }),
        }
      : {}),
    // The save holds the network's `#settings`, as every DNS rewrite does.
    rewriteDns: () => writeTunnelDns(network, subject),
  }
}

async function removeGateway(
  gateway: Pick<GatewayOverview, "id" | "relayId">,
  relayById: ReadonlyMap<string, PersistedRelay>,
  mode: "commit" | "prepare" | "rollback",
  subject: string,
  controlPlaneDeviceRemoved = false
): Promise<void> {
  const relay = relayById.get(gateway.relayId)
  if (!relay) throw new Error("The network's node is unavailable")
  await relayRpc(
    relay,
    "tunnel.remove",
    { controlPlaneDeviceRemoved, id: gateway.id, mode },
    120_000,
    subject
  )
}

async function invalidateRelaySnapshots(
  relayIds: ReadonlyArray<string>
): Promise<void> {
  await Promise.all(
    [...new Set(relayIds)].map((relayId) =>
      runAppEffect(
        "relay.tailscale.snapshot.invalidate",
        invalidateRelayCache(relayCachePolicy.snapshot(relayId))
      )
    )
  )
}

function gatewayHostname(
  stackName: string,
  relayName: string,
  relayId: string
): string {
  const slug = `${stackName}-${relayName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
  const suffix = createHash("sha256").update(relayId).digest("hex").slice(0, 6)
  return `${slug.slice(0, Math.max(1, 56 - suffix.length)).replace(/-+$/u, "")}-${suffix}`
}

function loadTunnelDefinitions() {
  return runAppEffect("tunnel.load", loadTunnelDefinitionsEffect())
}

function saveTunnelDefinition(
  definition: TunnelDefinition,
  ownerId: string,
  releasedDomains: string[]
) {
  return runAppEffect(
    "tunnel.save",
    saveTunnelDefinitionEffect(definition, ownerId, releasedDomains)
  )
}

export function loadTunnelCredential(id: string) {
  return runAppEffect("tunnel.integration.load", loadTunnelCredentialEffect(id))
}

function createTailscaleNodeAuthKey(
  credential: TailscaleOAuthCredential,
  nodeName: string
) {
  return runAppEffect(
    "tailscale.authKey.create",
    createTailscaleNodeAuthKeyEffect(credential, nodeName)
  )
}

function removeTailscaleControlPlaneDevice(
  credential: TailscaleOAuthCredential,
  gateway: Pick<GatewayOverview, "hostname" | "subnet"> & {
    status: Pick<GatewayOverview["status"], "ipv4Address">
  }
) {
  return runAppEffect(
    "tailscale.controlPlane.removeDevice",
    removeTailscaleControlPlaneDeviceEffect(credential, gateway)
  )
}

async function synchronizeTailscaleControlPlane(
  credential: TailscaleOAuthCredential,
  stack: TunnelOverview & { previousDomains?: ReadonlyArray<string> }
) {
  const result = await runAppEffect(
    "tailscale.controlPlane.sync",
    syncTailscaleControlPlaneEffect(credential, stack)
  )
  await recordTailscaleSync(stack.id, null)
  return result
}

export function inspectTailscaleControlPlane(
  credential: TailscaleOAuthCredential,
  stack: TunnelOverview,
  previousDomains?: ReadonlyArray<string>
) {
  return runAppEffect(
    "tailscale.controlPlane.inspect",
    inspectTailscaleControlPlaneEffect(credential, {
      ...stack,
      ...(previousDomains ? { previousDomains } : {}),
    })
  )
}

function recordTailscaleSync(id: string, error: string | null) {
  return runAppEffect(
    "tunnel.integration.recordSync",
    recordTunnelSyncEffect(id, error)
  )
}

function replaceTunnelDefinition(
  definitions: ReadonlyArray<TunnelDefinition>,
  next: TunnelDefinition
): Array<TunnelDefinition> {
  return [
    ...definitions.filter((definition) => definition.id !== next.id),
    next,
  ]
}

async function requireUnusedDomains(
  definitions: ReadonlyArray<TunnelDefinition>,
  id: string,
  domains: ReadonlyArray<string>,
  showConflictDetails: boolean
): Promise<void> {
  for (const definition of definitions) {
    if (definition.id === id) continue
    const taken = domains.find((domain) => definition.domains.includes(domain))
    if (taken) {
      throw new Error(
        showConflictDetails
          ? `.${taken} is already a TLD of ${definition.name}`
          : `.${taken} is already in use`
      )
    }
  }
  // Nor may it overlap a public domain, which it would answer for on its
  // tailnet.
  const conflict = await runAppEffect(
    "domains.tunnelConflict",
    tunnelDomainConflictEffect(domains, id)
  )
  if (conflict)
    throw new Error(
      showConflictDetails ? conflict : "A TLD conflicts with an existing domain"
    )
}

export function requireCompleteGatewayList(
  unavailableRelays: TunnelsResult["unavailableRelays"]
): void {
  if (unavailableRelays.length === 0) return
  const names = unavailableRelays.map(({ name }) => name).join(", ")
  throw new Error(
    `tunnels cannot be changed while these Relays are unavailable: ${names}`
  )
}

function tailscaleOverviewForGateways(
  definition: TunnelDefinition,
  gateways: ReadonlyArray<GatewayOverview>,
  previousDomains?: ReadonlyArray<string>
): TunnelOverview & { previousDomains?: ReadonlyArray<string> } {
  // Tailscale is told its routes and TLDs, never its members' names.
  return {
    ...definition,
    access: { configure: true, manage: true, gateways: {} },
    dnsPending: {},
    names: [],
    bindings: gateways.flatMap(({ bindings, relayId, relayName }) =>
      bindings.map((binding) => ({
        ...binding,
        label: "",
        relayId,
        relayName,
      }))
    ),
    gateways: [...gateways],
    ...(previousDomains ? { previousDomains } : {}),
  }
}

async function restoreTailscaleControlPlane(
  credential: TailscaleOAuthCredential,
  definition: TunnelDefinition,
  gateways: ReadonlyArray<GatewayOverview>
): Promise<void> {
  await runAppEffect(
    "tailscale.controlPlane.restore",
    syncTailscaleControlPlaneEffect(
      credential,
      tailscaleOverviewForGateways(definition, gateways)
    )
  )
}

async function reconcileTailscaleDomainAfterDefinitionFailure(
  credential: TailscaleOAuthCredential,
  failedDefinition: TunnelDefinition,
  relays: ReadonlyArray<PersistedRelay>
): Promise<TunnelDefinition | null> {
  // The losing request may already have replaced this split-DNS entry. Clear
  // it on that tunnel before restoring whichever network actually won the
  // database uniqueness race.
  await runAppEffect(
    "tailscale.controlPlane.domain.clearAfterDefinitionFailure",
    syncTailscaleControlPlaneEffect(
      credential,
      tailscaleOverviewForGateways(failedDefinition, [])
    )
  )

  const [definitions, current] = await Promise.all([
    loadTunnelDefinitions(),
    loadGateways(relays),
  ])
  requireCompleteGatewayList(current.unavailableRelays)
  const owner =
    definitions.find(
      (definition) =>
        definition.id !== failedDefinition.id &&
        definition.domains.some((domain) =>
          failedDefinition.domains.includes(domain)
        )
    ) ?? null
  if (!owner) return null

  // Clearing the losing request's tunnel is sufficient when the database
  // owner is not integrated. Never use one network's `/tunnel/-` credential
  // to modify another network's DNS or routes.
  if (!owner.integration) return owner
  const ownerCredential = await loadTunnelCredential(owner.id)
  await synchronizeTailscaleControlPlane(
    ownerCredential,
    tailscaleOverviewForGateways(
      owner,
      current.gateways.filter((gateway) => gateway.tailnetId === owner.id)
    )
  )
  return owner
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Tailscale setup failed"
}

function recordTailscaleSyncFailure(id: string) {
  return (cause: unknown) =>
    promiseEffect(() => recordTailscaleSync(id, errorMessage(cause))).pipe(
      Effect.andThen(
        Effect.sync(() => {
          publishTailscaleChange()
        })
      )
    )
}

function promiseEffect<TResult>(
  run: () => PromiseLike<TResult>
): Effect.Effect<TResult, unknown> {
  return Effect.tryPromise({ try: run, catch: (cause) => cause })
}

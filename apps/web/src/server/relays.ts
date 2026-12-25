import { createServerFn } from "@tanstack/react-start"
import { Effect } from "effect"
import {
  instanceIdSchema,
  relayIdSchema as relayFingerprintSchema,
  relayFileRootId,
  relayHostAccessSchema,
  relayProxyBrowserMetadataSchema,
  relayProxyDiagnosticsSchema,
  relayProxySettingsSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { promiseEffect } from "@/effect/promise"
import { kilnOwnedEffect } from "@/effect/relay-owners"
import {
  relayWorkspacesEffect,
  requireWorkspaceForRelay,
} from "@/effect/workspaces"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { OwningWorkspace } from "@/lib/workspaces"
import {
  relayScope,
  resolveScopeAuthorization,
  type ScopeAuthorization,
} from "@/lib/scope-authorization.server"
import {
  permissionsForRelayClientPolicy,
  type AccessPermission,
} from "@workspace/contracts"
import { runAppEffect } from "@/effect/runtime"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { publishRelayProxyChange } from "@/lib/relay-proxy-realtime.server"
import type { PersistedRelay } from "@/lib/relay-registry"
import { exclusive, relayKey, shared } from "@/operations/lanes"
import { inLanes, operation, runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  changeRelayConnectionOperation,
  confirmRelayJoinSchema,
  confirmRelayJoinOperation,
  relayAdministration,
  relayAudit,
  relayCreator,
  relayJoinIdSchema,
  relayJoins,
  relayPart,
  renameRelayOperation,
  renameRelaySchema,
  changeRelayConnectionSchema,
} from "@/server/relay-operations.server"
import { removeRelayThenCleanup } from "@/server/relay-removal"
import { managedRelays } from "@/server/relay-snapshots.server"

export type ManagedRelay = PersistedRelay & {
  /** Whether the viewer may have it check other people's Apps. */
  canPoolUptime: boolean
  /** The one that owns it, or null if it's just been removed. */
  workspace: OwningWorkspace | null
}

const relayIdSchema = z.object({
  id: relayFingerprintSchema,
})
const relayEnabledSchema = relayIdSchema.extend({ enabled: z.boolean() })
const removeRelaySchema = relayIdSchema.extend({
  forgetBackups: z.boolean().default(false),
  removeVanityDomains: z.boolean().default(true),
})
const relayProxyInputSchema = relayProxySettingsSchema.extend({
  relayId: relayFingerprintSchema,
})
const relayProxyResponseSchema = z.object({
  diagnostics: relayProxyDiagnosticsSchema,
  settings: relayProxySettingsSchema,
})
const relayRoleSchema = z.enum(["custom", "full_access", "read_only"])
const createRelaySchema = z.object({
  installation: z.enum(["keep", "use"]),
  pairingUri: z.string().trim().min(64).max(32_768),
  // On when left out. A Relay Hearth already has keeps what it has.
  uptimeChecks: z.boolean().optional(),
  // The first of theirs with room when left out.
  workspaceId: instanceIdSchema.optional(),
})
const pairingRoleSchema = z.object({
  relayId: relayFingerprintSchema,
  role: z.enum(["full_access", "read_only"]),
})
const relayInvitationSchema = z.object({
  invitationId: z.uuid(),
  relayId: relayFingerprintSchema,
})
const relayClientSchema = z.object({
  clientId: z.string().min(1).max(128),
  relayId: relayFingerprintSchema,
})
const updateRelayClientSchema = relayClientSchema.extend({
  actions: z.array(z.string().min(1).max(120)).max(128).optional(),
  name: z.string().trim().min(1).max(120),
  role: relayRoleSchema,
  sourceCidrs: z.array(z.string().trim().min(1).max(128)).max(16),
})
const previewPairingSchema = z.object({
  pairingUri: z.string().trim().min(64).max(32_768),
})

async function requireRelayCreationAccess() {
  const user = await requireEligibleResourceUser()
  await runAppEffect("relays.mayAdd", relayCreator(user))
  return user
}

/** Resolve Relay-wide authority once so later checks stay local to the set. */
async function authorizeRelayAdministration(
  relayId: string,
  permission: AccessPermission = "relay.configure"
) {
  const user = await requireEligibleResourceUser()
  const authorization = await resolveScopeAuthorization({
    scope: relayScope(relayId),
    user,
  })
  authorization.require(permission)
  return { authorization, user }
}

async function requireRelayAdministrator(
  relayId: string,
  permission: AccessPermission = "relay.configure"
) {
  return (await authorizeRelayAdministration(relayId, permission)).user
}

async function enabledRelay(relayId: string): Promise<PersistedRelay> {
  const { activeRelay } = await import("@/lib/relay-registry")
  return activeRelay(relayId)
}

export const getRelays = createServerFn({ method: "GET" }).handler(async () => {
  const user = await requireEligibleResourceUser()
  return describeRelays(user, await managedRelays(user))
})

// Pairs a Relay, or repairs one Hearth has, which replaces its credentials.
const pairRelay = operation<z.infer<typeof createRelaySchema>>()({
  name: "relay.pair",
  doing: "Pairing this Relay",
  authorize: ({ input, user }) =>
    Effect.gen(function* () {
      const person = yield* relayCreator(user)
      const preview = yield* promiseEffect(async () => {
        const { previewPairingUri } = await import("@/lib/relay-registry")
        return previewPairingUri(input.pairingUri)
      })
      if (preview.existingRelayId) {
        yield* relayAdministration(person, preview.existingRelayId)
      } else {
        // Before the Relay is asked, which it would pair for nothing.
        yield* requireWorkspaceForRelay(person, input.workspaceId)
      }
      return {
        relayId: preview.existingRelayId ?? preview.relayFingerprint,
        user: person,
      }
    }),
  locks: ({ context }) => [exclusive(relayKey(context.relayId))],
  run: ({ context: { user }, input }) =>
    promiseEffect(async () => {
      const { pairPersistedRelay } = await import("@/lib/relay-registry")
      const { installationWarning, relay } = await pairPersistedRelay(
        input.pairingUri,
        {
          canManageAnyRelay: isPlatformAdmin(user),
          userId: user.id,
        },
        input.installation,
        { uptimeChecks: input.uptimeChecks, workspaceId: input.workspaceId }
      )
      return {
        installationWarning,
        relay: (await describeRelays(user, [relay]))[0]!,
      }
    }),
  audit: ({ context }) => relayAudit(context.relayId),
})

export const addRelay = createServerFn({ method: "POST" })
  .validator(createRelaySchema)
  .handler(async ({ data }) =>
    runOperationPromise(pairRelay, data, {
      user: await requireEligibleResourceUser(),
    })
  )

function describeRelays(
  user: AuthenticatedUser,
  relays: ReadonlyArray<PersistedRelay>
): Promise<Array<ManagedRelay>> {
  return runAppEffect(
    "relays.describe",
    Effect.gen(function* () {
      const [workspaces, kilnOwned] = yield* Effect.all(
        [
          relayWorkspacesEffect(),
          isPlatformAdmin(user)
            ? kilnOwnedEffect()
            : Effect.succeed(() => false),
        ],
        { concurrency: 2 }
      )
      return relays.map((relay) => ({
        ...relay,
        canPoolUptime: kilnOwned(relay),
        workspace: workspaces.get(relay.id) ?? null,
      }))
    })
  )
}

export const updateRelay = createServerFn({ method: "POST" })
  .validator(changeRelayConnectionSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeRelayConnectionOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Which side opened the Relay's control connection, while it's connected.
export const getRelayConnection = createServerFn({ method: "GET" })
  .validator(relayIdSchema)
  .handler(async ({ data }) => {
    const user = await requireRelayAdministrator(data.id, "relay.read")
    const [
      {
        activeRelayRoute,
        relayConnectionState,
        relayRouteChecks,
        relayConnectionSnapshot,
      },
      { hearthDialUrl, relayControlEndpoint, relayControlSocketUrl },
      { loadPersistedRelay },
    ] = await Promise.all([
      import("@/lib/relay-connection"),
      import("@/lib/relay-control-endpoint"),
      import("@/lib/relay-registry"),
    ])
    const relay = await loadPersistedRelay(data.id)
    if (!relay) throw new Error("Relay not found")
    const target = hearthDialUrl()
    const advertised = relayConnectionSnapshot(data.id)?.relay
    return {
      canRestrict: isPlatformAdmin(user),
      active: activeRelayRoute(data.id),
      checks: relayRouteChecks(data.id),
      advertised: {
        publicHost: advertised?.publicHost ?? null,
        host: advertised?.sftp.host ?? null,
      },
      dialIn: relayControlSocketUrl(relayControlEndpoint(relay)),
      dialOut: target?.replace(/^http/u, "ws") ?? null,
      state: relayConnectionState(data.id),
    }
  })

export const checkRelay = createServerFn({ method: "POST" })
  .validator(relayIdSchema)
  .handler(async ({ data }) => {
    await requireRelayAdministrator(data.id, "relay.read")
    const { checkPersistedRelay } = await import("@/lib/relay-registry")
    return checkPersistedRelay(data.id)
  })

const changeRelayEnabled = operation<z.infer<typeof relayEnabledSchema>>()({
  name: "relay.enabled",
  doing: "Changing this Relay's settings",
  authorize: ({ input, user }) =>
    relayAdministration(user, input.id, "relay.pause"),
  locks: ({ input }) => [exclusive(relayPart(input.id, "settings"))],
  run: ({ input }) =>
    promiseEffect(async () => {
      const { setPersistedRelayEnabled } = await import("@/lib/relay-registry")
      return setPersistedRelayEnabled(input.id, input.enabled)
    }),
  audit: ({ input }) => relayAudit(input.id),
})

export const setRelayEnabled = createServerFn({ method: "POST" })
  .validator(relayEnabledSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeRelayEnabled, data, {
      user: await requireEligibleResourceUser(),
    })
  )

// Deletes the Relay holding it whole, so nothing else changes it
// meanwhile. Its domains and backups are let go of once it's gone.
const deleteRelay = operation<z.infer<typeof removeRelaySchema>>()({
  name: "relay.remove",
  doing: "Removing this Relay",
  authorize: ({ input, user }) =>
    relayAdministration(user, input.id, "relay.delete"),
  locks: ({ input }) => [exclusive(relayKey(input.id))],
  run: ({ input }) =>
    promiseEffect(async () => {
      const { deletePersistedRelay } = await import("@/lib/relay-registry")
      await deletePersistedRelay(input.id)
    }).pipe(
      Effect.andThen(
        promiseEffect(() => import("@/effect/alerts")).pipe(
          Effect.flatMap(({ deleteAlertsEffect }) =>
            deleteAlertsEffect({ relayId: input.id })
          ),
          // The Relay is gone all the same.
          Effect.catch((cause) =>
            Effect.logWarning("Could not remove a Relay's alerts", cause)
          )
        )
      )
    ),
  audit: ({ input }) => relayAudit(input.id),
})

export const removeRelay = createServerFn({ method: "POST" })
  .validator(removeRelaySchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    return removeRelayThenCleanup(
      {
        forgetBackups: data.forgetBackups,
        relayId: data.id,
        removeVanityDomains: data.removeVanityDomains,
      },
      {
        deleteRelay: () => runOperationPromise(deleteRelay, data, { user }),
        forgetBackups: async () => {
          const { forgetRelayBackupsEffect } = await import("@/effect/backups")
          return runAppEffect(
            "backups.forgetRelay",
            forgetRelayBackupsEffect(data.id)
          )
        },
        // Each name goes under its resource's DNS lock.
        removeManagedDomains: async () => {
          const { removeRelayAddressesEffect } =
            await import("@/server/addresses.server")
          return runAppEffect(
            "addresses.removeRelay",
            removeRelayAddressesEffect(data.id, data.removeVanityDomains)
          )
        },
      }
    )
  })

// A join is its person's alone until a Relay answers it, so opening or
// refreshing one changes nothing anyone else holds.
const openJoin = operation<
  z.infer<ReturnType<typeof relayJoinIdSchema.partial>>
>()({
  name: "relay.join.open",
  doing: "Preparing to add a Relay",
  authorize: ({ user }) => relayCreator(user),
  locks: () => [],
  run: ({ context: user, input }) =>
    relayJoins().pipe(
      Effect.flatMap(({ openRelayJoinEffect }) =>
        openRelayJoinEffect(user.id, input.joinId)
      )
    ),
})

/** The person's join for the Add Relay dialog's install command. */
export const openRelayJoin = createServerFn({ method: "POST" })
  .validator(relayJoinIdSchema.partial())
  .handler(async ({ data }) =>
    runOperationPromise(openJoin, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const getRelayJoin = createServerFn({ method: "GET" })
  .validator(relayJoinIdSchema)
  .handler(async ({ data }) => {
    const user = await requireRelayCreationAccess()
    const { relayJoinViewEffect } = await import("@/server/relay-join.server")
    return runAppEffect(
      "relay.join.get",
      relayJoinViewEffect(user.id, data.joinId)
    )
  })

const refreshJoin = operation<z.infer<typeof relayJoinIdSchema>>()({
  name: "relay.join.refresh",
  doing: "Preparing to add a Relay",
  authorize: ({ user }) => relayCreator(user),
  locks: () => [],
  run: ({ context: user, input }) =>
    relayJoins().pipe(
      Effect.flatMap(({ refreshRelayJoinEffect }) =>
        refreshRelayJoinEffect(user.id, input.joinId)
      )
    ),
})

export const refreshRelayJoin = createServerFn({ method: "POST" })
  .validator(relayJoinIdSchema)
  .handler(async ({ data }) =>
    runOperationPromise(refreshJoin, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const confirmRelayJoin = createServerFn({ method: "POST" })
  .validator(confirmRelayJoinSchema)
  .handler(async ({ data }) =>
    runOperationPromise(confirmRelayJoinOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const previewRelayPairing = createServerFn({ method: "POST" })
  .validator(previewPairingSchema)
  .handler(async ({ data }) => {
    const { previewPairingUri } = await import("@/lib/relay-registry")
    await requireRelayCreationAccess()
    const preview = await previewPairingUri(data.pairingUri)
    if (preview.existingRelayId) {
      await requireRelayAdministrator(preview.existingRelayId)
    }
    return preview
  })

export const getRelayAdministration = createServerFn({ method: "GET" })
  .validator(relayIdSchema)
  .handler(async ({ data }) => {
    const { authorization } = await authorizeRelayAdministration(
      data.id,
      "relay.connections.read"
    )
    const registry = await import("@/lib/relay-registry")
    const administration = await registry.getRelayAdministration(data.id)
    return {
      ...administration,
      audits: authorization.allows("relay.audit.read")
        ? administration.audits
        : [],
    }
  })

const inviteRelayClient = operation<z.infer<typeof pairingRoleSchema>>()({
  name: "relay.invitation.create",
  doing: "Changing this Relay's connections",
  authorize: ({ input, user }) =>
    relayAdministration(user, input.relayId, "relay.connections.manage"),
  locks: ({ input }) => [exclusive(relayPart(input.relayId, "connections"))],
  run: ({ context: { authorization, user }, input }) =>
    promiseEffect(async () => {
      const { createRelayPairingInvitation } =
        await import("@/lib/relay-registry")
      requireMachineClientDelegation(authorization, input.role)
      return createRelayPairingInvitation(input, user.id)
    }),
  audit: ({ input }) => relayAudit(input.relayId),
})

export const createRelayInvitation = createServerFn({ method: "POST" })
  .validator(pairingRoleSchema)
  .handler(async ({ data }) =>
    runOperationPromise(inviteRelayClient, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const revokeInvitation = operation<z.infer<typeof relayInvitationSchema>>()({
  name: "relay.invitation.revoke",
  doing: "Changing this Relay's connections",
  authorize: ({ input, user }) =>
    relayAdministration(user, input.relayId, "relay.connections.manage"),
  locks: ({ input }) => [exclusive(relayPart(input.relayId, "connections"))],
  run: ({ context: { user }, input }) =>
    promiseEffect(async () => {
      const { revokeRelayPairingInvitation } =
        await import("@/lib/relay-registry")
      return { revoked: await revokeRelayPairingInvitation(input, user.id) }
    }),
  audit: ({ input }) => relayAudit(input.relayId),
})

export const revokeRelayInvitation = createServerFn({ method: "POST" })
  .validator(relayInvitationSchema)
  .handler(async ({ data }) =>
    runOperationPromise(revokeInvitation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const changeClientPolicy = operation<z.infer<typeof updateRelayClientSchema>>()(
  {
    name: "relay.client.update",
    doing: "Changing this Relay's connections",
    authorize: ({ input, user }) =>
      relayAdministration(user, input.relayId, "relay.connections.manage"),
    locks: ({ input }) => [exclusive(relayPart(input.relayId, "connections"))],
    run: ({ context: { authorization, user }, input }) =>
      promiseEffect(async () => {
        const { updateRelayClientPolicy, getRelayAdministration } =
          await import("@/lib/relay-registry")
        const actions =
          input.actions ??
          (input.role === "custom"
            ? ((await getRelayAdministration(input.relayId)).clients.find(
                (client) => client.id === input.clientId
              )?.actions ?? [])
            : [])
        requireMachineClientDelegation(authorization, input.role, actions)
        return updateRelayClientPolicy({ ...input, actions }, user.id)
      }),
    audit: ({ input }) => relayAudit(input.relayId),
  }
)

export const updateRelayClient = createServerFn({ method: "POST" })
  .validator(updateRelayClientSchema)
  .handler(async ({ data }) =>
    runOperationPromise(changeClientPolicy, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const revokeClient = operation<z.infer<typeof relayClientSchema>>()({
  name: "relay.client.revoke",
  doing: "Changing this Relay's connections",
  authorize: ({ input, user }) =>
    relayAdministration(user, input.relayId, "relay.connections.manage"),
  locks: ({ input }) => [exclusive(relayPart(input.relayId, "connections"))],
  run: ({ context: { user }, input }) =>
    promiseEffect(async () => {
      const { revokeRelayClient } = await import("@/lib/relay-registry")
      return { revoked: await revokeRelayClient(input, user.id) }
    }),
  audit: ({ input }) => relayAudit(input.relayId),
})

export const revokeHearthClient = createServerFn({ method: "POST" })
  .validator(relayClientSchema)
  .handler(async ({ data }) =>
    runOperationPromise(revokeClient, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const renameRelay = createServerFn({ method: "POST" })
  .validator(renameRelaySchema)
  .handler(async ({ data }) =>
    runOperationPromise(renameRelayOperation, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const getRelayProxy = createServerFn({ method: "GET" })
  .validator(relayIdSchema)
  .handler(async ({ data }) => {
    await requireRelayAdministrator(data.id, "relay.read")
    const [relay, { relayRpc }] = await Promise.all([
      enabledRelay(data.id),
      import("@/lib/relay-connection"),
    ])
    return relayProxyResponseSchema.parse(
      await relayRpc(relay, "relay.proxy.read", {}, 15_000)
    )
  })

// Every web route the Relay's proxy serves that the user may see, for the
// infrastructure map. Null from Relays that predate it.
export const getRelayWebRoutes = createServerFn({ method: "GET" })
  .validator(relayIdSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { relayWebRoutesHandler } =
      await import("@/server/relay-web-routes.server")
    return relayWebRoutesHandler(user, data.id)
  })

// Files the Info page opens in the Relay's host files: its database, and the
// bundled Traefik's config in that mode. Paths are relative to the host's
// root, as the Files tab's are. Each is pinned there the first time. Both
// reads need only relay.read on the Relay, so a connection that can browse
// host files can always find these.
export const getRelayHostFiles = createServerFn({ method: "GET" })
  .validator(relayIdSchema)
  .handler(async ({ data }) => {
    await requireRelayAdministrator(data.id, "relay.files.read")
    const [relay, { relayRpc }] = await Promise.all([
      enabledRelay(data.id),
      import("@/lib/relay-connection"),
    ])
    const [{ dataDirectory }, proxy] = await Promise.all([
      relayRpc(relay, "relay.host.read", {}, 15_000).then((value) =>
        relayHostAccessSchema.parse(value)
      ),
      relayRpc(
        relay,
        "relay.proxy.read",
        { includeDiagnostics: false },
        15_000
      ).then((value) => relayProxyBrowserMetadataSchema.parse(value)),
    ])
    const root = dataDirectory.replace(/^\/+/u, "")
    const files = {
      database: `${root}/network/relay.sqlite`,
      traefikConfig:
        proxy.mode === "traefik"
          ? `${root}/infrastructure/traefik/traefik.yaml`
          : null,
    }
    const [{ pinRelayHostFilesEffect }, { filePinsKey, fileRootKey }] =
      await Promise.all([
        import("@/lib/file-activity"),
        import("@/lib/file-lanes"),
      ])
    const rootId = relayFileRootId(relay.id)
    // Hearth pins these as its own work, in turn with people's pins, so the
    // limit holds.
    const pinned = await runAppEffect(
      "relay.hostFiles.pin",
      inLanes(
        "files.pinByDefault",
        "Pinning this Relay's files",
        [
          shared(fileRootKey(relay.id, rootId)),
          exclusive(filePinsKey(relay.id, rootId)),
        ],
        pinRelayHostFilesEffect(
          relay.id,
          [files.database, files.traefikConfig].filter((path) => path !== null)
        )
      )
    )
    if (pinned) {
      publishRealtimeChange({
        audience: { kind: "relays", relayIds: [relay.id] },
        scope: { instanceId: rootId, relayId: relay.id },
        topics: ["file-activity"],
        type: "hearth.invalidate",
      })
    }
    return files
  })

const saveRelayProxy = operation<z.infer<typeof relayProxyInputSchema>>()({
  name: "relay.proxy.save",
  doing: "Changing this Relay's proxy",
  authorize: ({ input, user }) => relayAdministration(user, input.relayId),
  locks: ({ input }) => [exclusive(relayPart(input.relayId, "proxy"))],
  run: ({ input, subject }) =>
    promiseEffect(async () => {
      const [relay, { relayRpc }] = await Promise.all([
        enabledRelay(input.relayId),
        import("@/lib/relay-connection"),
      ])
      const settings = relayProxySettingsSchema.parse({
        acmeEmail: input.acmeEmail,
        mode: input.mode,
        traefikImage: input.traefikImage,
      })
      return relayProxyResponseSchema.parse(
        await relayRpc(relay, "relay.proxy.write", settings, 240_000, subject)
      )
    }),
  audit: ({ input }) => relayAudit(input.relayId),
  publish: ({ input }) => publishRelayProxyChange(input.relayId),
})

export const updateRelayProxy = createServerFn({ method: "POST" })
  .validator(relayProxyInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveRelayProxy, data, {
      user: await requireEligibleResourceUser(),
    })
  )

const checkRelayRoute = operation<z.infer<typeof relayIdSchema>>()({
  name: "relay.publicRoute.check",
  doing: "Checking this Relay's public route",
  authorize: ({ input, user }) => relayAdministration(user, input.id),
  locks: ({ input }) => [exclusive(relayPart(input.id, "proxy"))],
  run: ({ context: { user }, input }) =>
    Effect.gen(function* () {
      const [relay, { tryRelayPublicRoute }] = yield* promiseEffect(() =>
        Promise.all([
          enabledRelay(input.id),
          import("@/server/relay-public-route.server"),
        ])
      )
      return yield* tryRelayPublicRoute(relay, {
        automatic: false,
        subject: user.id,
      })
    }),
  audit: ({ input }) => relayAudit(input.id),
  publish: ({ input }) => publishRelayProxyChange(input.id),
})

export const checkRelayPublicRoute = createServerFn({ method: "POST" })
  .validator(relayIdSchema)
  .handler(async ({ data }) =>
    runOperationPromise(checkRelayRoute, data, {
      user: await requireEligibleResourceUser(),
    })
  )

/** A machine client can operate directly against every child, so delegation uses Relay-wide authority. */
function requireMachineClientDelegation(
  authorization: ScopeAuthorization,
  role: "custom" | "full_access" | "read_only",
  actions: readonly string[] = []
): void {
  const required = permissionsForRelayClientPolicy(role, actions)
  if ([...required].some((permission) => !authorization.allows(permission)))
    throw new Error("The client policy exceeds your permissions on this Relay")
}

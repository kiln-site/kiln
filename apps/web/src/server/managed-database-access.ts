import {
  httpsBrickSource,
  permissionRelayReach,
  type RelayControlOperation,
  type RelayManagedDatabase,
} from "@workspace/contracts"

import {
  listManagedDatabaseDirectoryEffect,
  loadManagedDatabaseCredentialEffect,
} from "@/effect/managed-databases"
import { runAppEffect } from "@/effect/runtime"
import {
  isPlatformAdmin,
  listUserGrants,
  requireRelayPermission,
  type AccessGrant,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { withVisibleDatabaseMembers } from "@/lib/database-member-visibility"
import {
  accessPermissions,
  grantHasPermission,
  type AccessPermission,
} from "@/lib/permissions"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import type { PersistedRelay } from "@/lib/relay-registry"
import { activeRelay, listPersistedRelays } from "@/lib/relay-registry"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  instanceOwnerKey,
  instanceOwnersEffect,
} from "@/server/instance-owners.server"

// Server-only helpers for managed database requests. They live apart from
// the server functions in databases.ts: plain exports there would keep these
// server imports in the client bundle.

export async function authorizedDatabase(
  data: { databaseId: string; relayId: string },
  permission: AccessPermission
) {
  const user = await requireEligibleResourceUser()
  const relay = await requiredRelay(data.relayId)
  await requireRelayPermission({
    databaseId: data.databaseId,
    permission,
    relayId: data.relayId,
    user,
  })
  return { relay, user }
}

export async function requiredCredential(relayId: string, databaseId: string) {
  const credential = await runAppEffect(
    "managedDatabases.credential.internal",
    loadManagedDatabaseCredentialEffect(relayId, databaseId)
  )
  if (!credential) throw new Error("Database credentials are unavailable")
  return credential
}

export async function requiredRelay(id: string): Promise<PersistedRelay> {
  return activeRelay(id)
}

export async function databaseRpc(
  relay: PersistedRelay,
  operation: RelayControlOperation,
  payload: unknown,
  timeoutMs: number,
  subject?: string,
  signal?: AbortSignal
): Promise<unknown> {
  const { relayRpc } = await import("@/lib/relay-connection")
  return relayRpc(relay, operation, payload, timeoutMs, subject, signal)
}

/** The database as the user may see it: only members they may read. */
export async function databaseForViewer(
  user: AuthenticatedUser,
  relayId: string,
  database: RelayManagedDatabase
): Promise<RelayManagedDatabase> {
  const admin = isPlatformAdmin(user)
  return withVisibleDatabaseMembers(database, {
    admin,
    grants: admin ? [] : await listUserGrants(user.id, relayId),
    relayId,
  })
}

export function publishDatabaseChange(
  relayId: string,
  directoryChanged: boolean
): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { relayId },
    topics: directoryChanged
      ? ["databases", "database-directory"]
      : ["databases"],
    type: "hearth.invalidate",
  })
}

// What a database's pages check: what databases alone have, and what every
// instance has that reaches a database.
const databasePermissions = accessPermissions.filter(
  (permission) =>
    permission.startsWith("database.") ||
    permissionRelayReach(permission).includes("database")
)

/** The databases a person can see, each with what they may do to it. */
export async function readManagedDatabaseDirectory(user: AuthenticatedUser) {
  const [persistedRelays, grants, records] = await Promise.all([
    listPersistedRelays(),
    isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
    runAppEffect(
      "managedDatabases.directory",
      listManagedDatabaseDirectoryEffect()
    ),
  ])
  const relays = persistedRelays.filter((relay) => relay.enabled)
  const relayNames = new Map(relays.map((relay) => [relay.id, relay.name]))
  const readable = records.filter(
    (record) =>
      relayNames.has(record.relayId) &&
      hasDatabasePermission(
        user,
        grants,
        record.relayId,
        record.databaseId,
        "database.read"
      )
  )
  const owners = await runAppEffect(
    "managedDatabases.directory.owners",
    instanceOwnersEffect(
      user,
      "database",
      readable.map((record) => ({
        id: record.databaseId,
        relayId: record.relayId,
      }))
    )
  )
  return readable.flatMap((record) => {
    const relayName = relayNames.get(record.relayId)
    if (!relayName) return []
    return [
      {
        createdAt: record.createdAt,
        engine: record.engine,
        databaseName: record.databaseName,
        hostname: `database-${record.databaseId}`,
        brickId: record.brickId,
        brickSource: httpsBrickSource(record.brickSource),
        image: record.image,
        internalPort: record.internalPort,
        hasCredentials: true,
        permissions: databasePermissions.filter((permission) =>
          hasDatabasePermission(
            user,
            grants,
            record.relayId,
            record.databaseId,
            permission
          )
        ),
        id: record.databaseId,
        name: record.name,
        owner:
          owners.get(instanceOwnerKey(record.relayId, record.databaseId)) ??
          null,
        relayId: record.relayId,
        relayName,
        supportsImportExport: record.supportsImportExport,
      },
    ]
  })
}

function hasDatabasePermission(
  user: AuthenticatedUser,
  grants: ReadonlyArray<AccessGrant>,
  relayId: string,
  databaseId: string | undefined,
  permission: AccessPermission
): boolean {
  if (isPlatformAdmin(user)) return true
  return grants.some(
    (grant) =>
      grant.relayId === relayId &&
      grantHasPermission(grant, permission) &&
      (grant.resourceType === "relay" ||
        (grant.resourceType === "database" &&
          databaseId !== undefined &&
          grant.resourceId === databaseId))
  )
}

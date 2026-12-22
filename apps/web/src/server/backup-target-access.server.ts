import type {
  AccessGrantScopeType,
  BackupTarget,
  BackupTargetKind,
} from "@workspace/contracts"

import {
  PermissionDeniedError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import type { BackupReader } from "@/effect/backup-visibility"
import { readRelayVolumes } from "@/lib/volume-reads.server"
import {
  isPlatformAdmin,
  listUserGrants,
  type AccessGrant,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  appBackupPermission,
  grantsAllowBackup,
  type BackupAction,
} from "@/lib/backup-target-permissions"
import type { PersistedRelay } from "@/lib/relay-registry"
import { grantHasPermission } from "@/lib/permissions"

// Server-only checks of who may act on a target's backups; see
// lib/backup-target-permissions for the rules.

const actionVerbs: Record<BackupAction, string> = {
  "backup.create": "back up",
  "backup.delete": "delete backups of",
  "backup.download": "download backups of",
  "backup.read": "see backups of",
  "backup.restore": "restore",
}

const kindNames: Record<BackupTargetKind, string> = {
  database: "this database",
  instance: "this game server",
  platform: "Kiln",
  volume: "this volume",
}

/**
 * Whose backups a person sees. Backup grants live on Relays, game servers,
 * and databases, never on one App; an App's backups follow the App's own
 * permissions.
 */
export async function backupReader(
  user: AuthenticatedUser
): Promise<BackupReader> {
  if (isPlatformAdmin(user)) {
    return { allowedScopes: [], appScopes: [], isAdmin: true }
  }
  const grants = await listUserGrants(user.id)
  return {
    allowedScopes: grants.filter(
      (grant): grant is AccessGrant & { resourceType: AccessGrantScopeType } =>
        grant.resourceType !== "app" && grantHasPermission(grant, "backup.read")
    ),
    appScopes: grants.flatMap((grant) =>
      (grant.resourceType === "relay" || grant.resourceType === "app") &&
      grantHasPermission(grant, appBackupPermission("backup.read"))
        ? [
            {
              appId: grant.resourceType === "app" ? grant.resourceId : null,
              relayId: grant.relayId,
            },
          ]
        : []
    ),
    isAdmin: false,
  }
}

/** Refuses an action on a target's backups the user may not take. */
export async function requireBackupTargetPermission(
  user: AuthenticatedUser,
  relayId: string,
  target: BackupTarget,
  action: BackupAction
): Promise<void> {
  if (isPlatformAdmin(user)) return
  const grants = await listUserGrants(user.id, relayId)
  if (!grantsAllowBackup(grants, { ...target, relayId }, action)) {
    throw new PermissionDeniedError({
      message: `You do not have permission to ${actionVerbs[action]} ${kindNames[target.kind]}`,
    })
  }
}

/**
 * The Apps that use a volume, as its Relay says: every App whose
 * configuration or containers mount it. Fails while the Relay can't tell,
 * rather than answering too few.
 */
export async function backupTargetUsers(
  relay: PersistedRelay,
  target: BackupTarget & { kind: "volume" },
  userId: string
): Promise<Array<string>> {
  const users = (await volumeUsersOf(relay, userId))(target.id)
  if (!users)
    throw ResourceNotFoundError.make({
      message: "Volume not found on this Relay",
      resource: "volume",
    })
  return users
}

/**
 * Who uses each of a Relay's volumes, asked of it once: the Apps whose
 * configuration or containers mount one, or null for a volume it doesn't
 * have. Asking of one it has fails while the Relay can't tell, rather than
 * answering too few.
 */
export async function volumeUsersOf(
  relay: PersistedRelay,
  userId: string
): Promise<(volumeId: string) => Array<string> | null> {
  const { protection, volumes } = await readRelayVolumes(relay, userId)
  return (volumeId) => {
    const volume = volumes.find((candidate) => candidate.id === volumeId)
    if (!volume) return null
    if (!protection.ready) {
      throw new StateConflictError({
        message: `The Relay doesn't know yet which Apps use this volume${protection.reason ? `: ${protection.reason}` : ""}`,
      })
    }
    return [...new Set(volume.users.map((user) => user.appId))]
  }
}

/**
 * Refuses unless the user holds `permission` on every App: each App a
 * stopped backup stops and starts again takes `instance.power.stop`, as
 * stopping it does; each App using what a restore replaces takes the
 * permission that writes its files.
 */
export async function requireAppsPermission(
  user: AuthenticatedUser,
  relayId: string,
  appIds: ReadonlyArray<string>,
  permission: "instance.files.write" | "instance.power.stop",
  reason: string
): Promise<void> {
  if (isPlatformAdmin(user) || appIds.length === 0) return
  const grants = await listUserGrants(user.id, relayId)
  const denied = appIds.some(
    (appId) =>
      !grants.some(
        (grant) =>
          grant.relayId === relayId &&
          grantHasPermission(grant, permission) &&
          (grant.resourceType === "relay" ||
            (grant.resourceType === "app" && grant.resourceId === appId))
      )
  )
  if (denied) throw new PermissionDeniedError({ message: reason })
}

/**
 * Refuses a restore unless the user may restore the target and write the
 * files of every App that uses it.
 */
export async function requireBackupTargetRestore(
  user: AuthenticatedUser,
  relay: PersistedRelay,
  target: BackupTarget & { kind: "volume" }
): Promise<void> {
  await requireBackupTargetPermission(user, relay.id, target, "backup.restore")
  await requireAppsPermission(
    user,
    relay.id,
    await backupTargetUsers(relay, target, user.id),
    "instance.files.write",
    "Restoring this volume replaces files every App that uses it reads; you need permission to change each App's files"
  )
}

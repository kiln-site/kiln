import { createHash, randomBytes, randomUUID } from "node:crypto"

import {
  PermissionDeniedError,
  RelayUnavailableError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { readAppVolumes } from "@/lib/volume-reads.server"
import {
  relaySnapshotSchema,
  type AccessGrantScopeType,
  type BackupArtifactKind,
  type BackupDownloadFormat,
  type BackupTarget,
} from "@workspace/contracts"

import { createBackupDownloadShareEffect } from "@/effect/backup-download-shares"
import {
  cancelCreateInHearthEffect,
  forgetBackupEffect,
  getBackupCatalogRecordEffect,
  linkBackupEffect,
  listBackupCatalogPageEffect,
  getBackupPolicyEffect,
  getBackupUsageEffect,
  reconcileBackupTaskEffect,
  renameBackupEffect,
  reserveBackupCopyEffect,
  reserveBackupDeleteEffect,
  reserveBackupExportEffect,
  reserveBackupRestoreEffect,
  reserveDatabaseBackupEffect,
  reserveInstanceBackupEffect,
  reserveResourceBackupEffect,
  updateBackupExcludesEffect,
  updateBackupLimitsEffect,
  type BackupCatalogRecord,
  type BackupCatalogPageRecord,
  type BackupDispatch,
  backupExportStateEffect,
} from "@/effect/backups"
import { listManagedDatabaseRecordsEffect } from "@/effect/managed-databases"
import { attachRelayOwnersEffect } from "@/effect/relay-owners"
import { loadBackupStorageEffect } from "@/backups/destinations/s3"
import {
  backupDestinationRefusal,
  backupDestinationUse,
} from "@/backups/destinations/use"
import { prepareBackupDestinationDownload } from "@/backups/destinations"
import { runAppEffect } from "@/effect/runtime"
import {
  hasPlatformPermission,
  isPlatformAdmin,
  listUserGrants,
  requireRelayPermission,
  type AccessGrant,
} from "@/lib/access-control"
import { hasBackupPermission } from "@/lib/backup-access"
import { appBackupPermission } from "@/lib/backup-target-permissions"
import {
  requireBackupTargetPermission,
  requireBackupTargetRestore,
} from "@/server/backup-target-access.server"
import { loadAppConfigEffect } from "@/effect/managed-apps"
import { recoverPromise } from "@/effect/promise"
import { configuredVolumeIds } from "@/lib/app-volume-references.server"
import { grantHasPermission } from "@/lib/permissions"
import { scheduleBackupCopyProcessing } from "@/lib/backup-copy"
import { requestBackupRetention } from "@/lib/backup-maintenance.server"
import { selectBackupCopySource } from "@/lib/backup-copy-source"
import {
  publishBackupChange,
  publishBackupSettingsChange,
} from "@/lib/backup-realtime.server"
import { signLocalBackupDownload } from "@/backups/destinations/local"
import { relayRpc } from "@/lib/relay-connection"
import { kilnInstallationId } from "@/effect/installation"
import { kilnPublicUrl } from "@/lib/environment"
import {
  cancelCreateForDelete,
  dispatchBackupTask,
  reconcileRelayBackups,
  relayHoldsTask,
  relayTaskReply,
  scheduleBackupReconciliation,
} from "@/lib/backup-reconciliation"
import {
  activeRelay,
  listPersistedRelays,
  type PersistedRelay,
} from "@/lib/relay-registry"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  backupRunsQueryFingerprint,
  normalizeBackupRunsQuery,
  type BackupRun,
  type BackupRunsPage,
  type BackupRunsQuery,
} from "@/lib/backup-runs"
import {
  decodeBackupRunCursor,
  encodeBackupRunCursor,
} from "@/lib/backup-run-cursor.server"
import type {
  BackupDownloadInput,
  BackupExcludesInput,
  BackupExportStateInput,
  BackupIdInput,
  BackupLimitsInput,
  BackupPolicyInput,
  BackupRemovalInput,
  BackupRestoreInput,
  BackupRunForQueryInput,
  CopyBackupInput,
  RenameBackupInput,
} from "@/server/backups"

// The backup server functions in ./backups authenticate the caller and hand
// the signed-in user to these handlers, which do everything else.

const backupRunsPageSize = 50

export async function getBackupRunsPageHandler(
  user: AuthenticatedUser,
  data: BackupRunsQuery,
  signal: AbortSignal
): Promise<BackupRunsPage> {
  const query = normalizeBackupRunsQuery(data)
  const fingerprint = backupRunsQueryFingerprint(query)
  const cursor = decodeBackupRunCursor(query.cursor, fingerprint, query.sort)
  const page = await runAppEffect(
    "backups.page",
    listBackupCatalogPageEffect({
      ...(isPlatformAdmin(user)
        ? { allowedScopes: [], appScopes: [] }
        : backupReadableScopes(await listUserGrants(user.id))),
      app: query.app ? await appBackupFilter(query.app, user.id) : null,
      cursor,
      direction: query.direction,
      isAdmin: isPlatformAdmin(user),
      limit: backupRunsPageSize,
      scope: query.scope,
      search: query.search,
      sort: query.sort,
      status: query.status,
      userId: user.id,
    }),
    { signal }
  )
  const items = await publicBackupRuns(user, page.items)
  const last = items.at(-1)
  return {
    items,
    nextCursor:
      page.hasMore && last
        ? encodeBackupRunCursor({
            fingerprint,
            id: last.id,
            value: last.orderKey.value,
          })
        : null,
  }
}

export async function getBackupRunForQueryHandler(
  user: AuthenticatedUser,
  data: BackupRunForQueryInput,
  signal: AbortSignal
): Promise<BackupRun | null> {
  const query = normalizeBackupRunsQuery({ ...data, cursor: null })
  const page = await runAppEffect(
    "backups.getForQuery",
    listBackupCatalogPageEffect({
      ...(isPlatformAdmin(user)
        ? { allowedScopes: [], appScopes: [] }
        : backupReadableScopes(await listUserGrants(user.id))),
      app: query.app ? await appBackupFilter(query.app, user.id) : null,
      backupId: data.backupId,
      cursor: null,
      direction: query.direction,
      isAdmin: isPlatformAdmin(user),
      limit: 1,
      scope: query.scope,
      search: query.search,
      sort: query.sort,
      status: query.status,
      userId: user.id,
    }),
    { signal }
  )
  const [item] = await publicBackupRuns(user, page.items)
  return item ?? null
}

export async function syncBackupRunsHandler(
  user: AuthenticatedUser,
  subject: string
) {
  scheduleBackupCopyProcessing()
  const persistedRelays = await listPersistedRelays()
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  const readableRelayIds = new Set(
    grants.flatMap((grant) =>
      grantHasPermission(grant, "backup.read") ? [grant.relayId] : []
    )
  )
  const relays = persistedRelays.filter(
    (relay) =>
      relay.enabled && (isPlatformAdmin(user) || readableRelayIds.has(relay.id))
  )
  await Promise.allSettled(
    relays.map((relay) => reconcileRelayBackups(relay, subject))
  )
  return { synced: true as const }
}

async function publicBackupRuns(
  user: AuthenticatedUser,
  items: ReadonlyArray<BackupCatalogPageRecord>
): Promise<Array<BackupRun>> {
  const people = await runAppEffect(
    "backups.people",
    attachRelayOwnersEffect(
      items.map(({ record }) => ({ createdBy: record.createdBy })),
      false
    )
  )
  return items.map((item, index) => {
    const { createdBy, objectKey: _, scheduleName, ...record } = item.record
    const person =
      createdBy === user.id
        ? (user.name ?? user.email)
        : (people[index]?.ownerName ?? "Deleted user")
    return {
      ...record,
      artifacts: record.artifacts.map(
        ({ objectKey: __, ...artifact }) => artifact
      ),
      orderKey: { id: record.id, value: item.orderValue },
      relayPresent: item.relayPresent,
      startedBy: createdBy ? person : scheduleName,
      tagIds: item.tagIds,
    }
  })
}

export async function getBackupPolicyHandler(
  user: AuthenticatedUser,
  data: BackupPolicyInput
) {
  const target = await requireBackupPolicyTarget(data, user)
  return runAppEffect(
    "backups.getPolicy",
    getBackupPolicyEffect(data.relayId, target.kind, target.id)
  )
}

// Anyone who can read a target's backups can see how many it keeps.
export async function getBackupUsageHandler(
  user: AuthenticatedUser,
  data: BackupPolicyInput
) {
  let target = data.target
  if (target.kind === "platform") {
    if (!isPlatformAdmin(user)) {
      throw new PermissionDeniedError({
        message: "Platform backups require administrator access",
      })
    }
    target = { id: kilnInstallationId(), kind: "platform" }
  } else {
    await requireBackupTargetPermission(
      user,
      data.relayId,
      target,
      "backup.read"
    )
  }
  return runAppEffect(
    "backups.getUsage",
    getBackupUsageEffect(data.relayId, target.kind, target.id)
  )
}

const UNREACHED = Symbol("The Relay couldn't be asked")

/**
 * Stops a backup being made. One its Relay never received, or that waits on
 * a Relay that's away, is cancelled in Hearth, so it never waits for good.
 */
export async function cancelBackupHandler(
  user: AuthenticatedUser,
  data: BackupIdInput,
  subject: string
) {
  const backup = await runAppEffect(
    "backups.getForCancel",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (!backup)
    throw ResourceNotFoundError.make({
      message: "Backup not found",
      resource: "backup",
    })
  if (
    backup.taskKind !== "create" ||
    (backup.taskStatus !== "queued" && backup.taskStatus !== "running")
  ) {
    throw new Error("This backup is no longer being created")
  }
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  if (!hasBackupPermission(user, grants, backup, "backup.create")) {
    throw new PermissionDeniedError({
      message: "You do not have permission to cancel this backup",
    })
  }
  const relay = await requireBackupRelay(backup.relayId)
  const target = { id: backup.targetId, kind: backup.targetKind }
  const reply = await recoverPromise(
    () =>
      relayRpc(
        relay,
        "backup.task.cancel",
        { backupId: backup.id, target, taskId: backup.taskId },
        15_000,
        subject
      ),
    (cause) => {
      // A Relay's refusal carries a code; one that can't be reached has none.
      if (cause instanceof RelayUnavailableError && !cause.code) {
        return UNREACHED
      }
      throw cause
    }
  )
  if (reply === UNREACHED || reply === null || reply === undefined) {
    const cancelled = await runAppEffect(
      "backups.cancelInHearth",
      cancelCreateInHearthEffect(backup.taskId)
    )
    // The Relay may have it all the same, sent before it went away or as it
    // was asked: the next pass has it stop.
    scheduleBackupReconciliation(relay, subject)
    if (!cancelled) throw new Error("This backup is no longer being created")
    publishBackupChange(relay.id, backup.id)
    return { cancelled: true as const, relayAccepted: reply !== UNREACHED }
  }
  const task = await runAppEffect(
    "backups.cancelReply",
    relayTaskReply(reply, backup.taskId)
  )
  // Another task under its ID: the Relay left that alone, and this backup's
  // create isn't one it has to stop.
  if (
    !relayHoldsTask(task, {
      backupId: backup.id,
      kind: "create",
      target,
    })
  ) {
    throw new Error("This backup is no longer being created")
  }
  const changed = await runAppEffect(
    "backups.reconcileCancel",
    reconcileBackupTaskEffect(task, relay.id)
  )
  // Said however it ended: finished instead of cancelled is news too.
  publishBackupChange(relay.id, backup.id)
  // Finished before it could be stopped: a bucket copy it uploaded waits for
  // Hearth to see it, as after any report of a create that succeeded.
  if (changed && task.status === "succeeded") {
    const { requestBucketCopyChecks } =
      await import("@/lib/bucket-copy-checks.server")
    requestBucketCopyChecks()
  }
  if (task.status !== "cancelled") {
    throw new Error("This backup is no longer being created")
  }
  // Cancelled as Hearth has it: a success Hearth accepted first stays, and
  // a cancel answered after it changes nothing.
  const after = await runAppEffect(
    "backups.getAfterCancel",
    getBackupCatalogRecordEffect(backup.id)
  )
  if (after?.taskId !== backup.taskId || after.taskStatus !== "cancelled") {
    throw new Error("This backup is no longer being created")
  }
  return { cancelled: true as const, relayAccepted: true }
}

export async function deleteBackupHandler(
  user: AuthenticatedUser,
  data: BackupRemovalInput,
  subject: string
) {
  const backup = await runAppEffect(
    "backups.getForDelete",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (!backup)
    throw ResourceNotFoundError.make({
      message: "Backup not found",
      resource: "backup",
    })
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  const relayPresent = (await listPersistedRelays()).some(
    (relay) => relay.id === backup.relayId
  )
  if (data.mode === "forget") {
    if (!hasBackupPermission(user, grants, backup, "backup.read")) {
      throw new PermissionDeniedError({
        message: "You do not have permission to forget this backup",
      })
    }
    if (relayPresent) {
      throw new StateConflictError({
        message:
          "This Relay belongs to Hearth again. Refresh before removing the backup.",
      })
    }
    const forgetResult = await runAppEffect(
      "backups.forget",
      forgetBackupEffect(backup.id)
    )
    if (forgetResult === "relay_present") {
      throw new StateConflictError({
        message:
          "This Relay belongs to Hearth again. Refresh before removing the backup.",
      })
    }
    if (forgetResult === "not_found")
      throw ResourceNotFoundError.make({
        message: "Backup not found",
        resource: "backup",
      })
    publishBackupChange(backup.relayId, backup.id)
    return { forgotten: true as const }
  }
  if (!hasBackupPermission(user, grants, backup, "backup.delete")) {
    throw new PermissionDeniedError({
      message: "You do not have permission to delete this backup",
    })
  }
  if (!relayPresent) {
    throw new StateConflictError({
      message:
        "This Relay no longer belongs to Hearth. Refresh before forgetting the backup.",
    })
  }
  const relay = await requireBackupRelay(backup.relayId)
  const reservation = await runAppEffect(
    "backups.reserveDelete",
    reserveBackupDeleteEffect({
      backupId: backup.id,
      requestedBy: user.id,
      taskId: randomUUID(),
    })
  )
  publishBackupChange(relay.id, backup.id)
  // Only the record went: another backup still shares the archive, or
  // nothing can read what it named any more.
  if (reservation.kind === "removed") {
    return { forgotten: false as const, relayAccepted: true }
  }
  const dispatched = await Promise.allSettled([
    reservation.kind === "waiting"
      ? cancelCreateForDelete(relay, reservation.createTaskId, subject)
      : dispatchBackupTask(relay, reservation.dispatch, subject),
  ])
  return {
    forgotten: false as const,
    relayAccepted: dispatched[0]?.status === "fulfilled",
  }
}

export async function renameBackupHandler(
  user: AuthenticatedUser,
  data: RenameBackupInput
) {
  const backup = await runAppEffect(
    "backups.getForRename",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (!backup)
    throw ResourceNotFoundError.make({
      message: "Backup not found",
      resource: "backup",
    })
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  if (!hasBackupPermission(user, grants, backup, "backup.create")) {
    throw new PermissionDeniedError({
      message: "You do not have permission to rename this backup",
    })
  }
  const renamed = await runAppEffect(
    "backups.rename",
    renameBackupEffect({
      backupId: backup.id,
      name: data.name,
    })
  )
  if (!renamed)
    throw ResourceNotFoundError.make({
      message: "Backup not found",
      resource: "backup",
    })
  publishBackupChange(backup.relayId, backup.id)
  return { name: data.name }
}

export async function copyBackupToDestinationHandler(
  user: AuthenticatedUser,
  data: CopyBackupInput
) {
  const backup = await runAppEffect(
    "backups.getForCopy",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (!backup)
    throw ResourceNotFoundError.make({
      message: "Backup not found",
      resource: "backup",
    })
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  if (!hasBackupPermission(user, grants, backup, "backup.download")) {
    throw new PermissionDeniedError({
      message: "You do not have permission to copy this backup",
    })
  }
  if (backup.artifactKind === "restic_snapshot") {
    throw new Error("Incremental snapshots cannot be copied to S3")
  }
  await validateRequestedStorage(
    { storageIds: [data.storageId] },
    user.id,
    backup.targetKind === "platform"
  )
  const source = selectBackupCopySource(backup.artifacts)
  if (!source) {
    throw new Error("A successful backup file is required before copying")
  }
  const filename = source.filename ?? backup.filename
  if (!filename)
    throw new StateConflictError({ message: "Backup filename is unavailable" })
  const reserved = await runAppEffect(
    "backups.reserveCopy",
    reserveBackupCopyEffect({
      artifactKind: backup.artifactKind,
      backupId: backup.id,
      filename,
      relayId: backup.relayId,
      requestedBy: user.id,
      sourceArtifactId: source.id,
      storageId: data.storageId,
      targetId: backup.targetId,
      targetKind: backup.targetKind,
    })
  )
  scheduleBackupCopyProcessing()
  publishBackupChange(backup.relayId, backup.id)
  return { copied: false, queued: true, taskId: reserved.taskId }
}

export async function getBackupDownloadUrlHandler(
  user: AuthenticatedUser,
  data: BackupDownloadInput,
  subject: string
) {
  const backup = await runAppEffect(
    "backups.getForDownload",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (!backup) {
    throw ResourceNotFoundError.make({
      message: "Backup not found",
      resource: "backup",
    })
  }
  if (backup.status !== "available") {
    throw new StateConflictError({ message: "Backup is not available" })
  }
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  if (!hasBackupPermission(user, grants, backup, "backup.download")) {
    throw new PermissionDeniedError({
      message: "You do not have permission to download this backup",
    })
  }
  if (backup.artifactKind === "restic_snapshot") {
    return resticBackupDownload({
      afterExport: data.afterExport,
      backup,
      expiresInSeconds: data.expiresInSeconds,
      format: data.format,
      preview: data.preview,
      subject,
      user,
    })
  }
  const artifact = data.artifactId
    ? backup.artifacts.find((candidate) => candidate.id === data.artifactId)
    : (backup.artifacts.find(
        (candidate) =>
          candidate.status === "available" && candidate.storageId === null
      ) ??
      backup.artifacts.find((candidate) => candidate.status === "available"))
  if (!artifact || artifact.status !== "available") {
    throw new StateConflictError({ message: "Backup source is not available" })
  }
  const filename = artifact.filename ?? backup.filename
  if (!filename)
    throw new StateConflictError({ message: "Backup filename is unavailable" })
  // S3 artifacts download straight from the bucket; only local ones need the Relay.
  const relay =
    artifact.storageId === null
      ? await requireBackupRelay(backup.relayId)
      : null
  const { download, sourceName } = await runAppEffect(
    "backups.prepareDownload",
    prepareBackupDestinationDownload({
      // A linked backup's archive is kept under the backup it was made as.
      backup: { id: backup.linkedFrom?.backupId ?? backup.id },
      expiresInSeconds: data.expiresInSeconds,
      filename,
      objectKey: artifact.objectKey,
      relay,
      storageId: artifact.storageId,
      subject,
    })
  )
  // Unshared, the link goes to whoever asked, who saves it under its name.
  if (!data.preview) return { ...download, filename }

  const id = randomBytes(12).toString("base64url")
  await runAppEffect(
    "backups.downloadShares.create",
    createBackupDownloadShareEffect({
      artifactKind: backup.artifactKind,
      backupId: backup.id,
      backupName: backup.name,
      bytes: artifact.bytes ?? backup.bytes,
      checksumSha256: artifact.checksumSha256 ?? backup.checksumSha256,
      createdAt: backup.createdAt,
      downloadUrl: download.url,
      expiresAt: download.expiresAt,
      filename,
      sharedBy: user.name,
      sourceName,
      targetId: backup.targetId,
      targetKind: backup.targetKind,
      tokenHash: createHash("sha256").update(id).digest("hex"),
    })
  )
  const shareUrl = new URL(`/downloads/${id}`, kilnPublicUrl())
  return { expiresAt: download.expiresAt, url: shareUrl.toString() }
}

// Reads how a snapshot's export is coming along, starting nothing: one that
// failed or expired is prepared again by asking for the download again.
export async function getBackupExportStateHandler(
  user: AuthenticatedUser,
  data: BackupExportStateInput
) {
  const backup = await runAppEffect(
    "backups.getForExportState",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (!backup) throw new Error("Backup is not available")
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  if (!hasBackupPermission(user, grants, backup, "backup.download")) {
    throw new PermissionDeniedError({
      message: "You do not have permission to download this backup",
    })
  }
  return runAppEffect(
    "backups.exportState",
    backupExportStateEffect(backup.id, data.format)
  )
}

/** Where a restore goes: the backup's own resource, or `targetId` of its kind. */
export function backupRestoreDestination(
  backup: Pick<BackupCatalogRecord, "targetId" | "targetKind">,
  targetId: string | undefined
): BackupTarget {
  return { id: targetId ?? backup.targetId, kind: backup.targetKind }
}

/**
 * Restoring a backup into its own resource takes permission to restore it.
 * Restoring it into another copies its data there, so it takes permission
 * to download the backup, as linking it to a copy does, and to restore the
 * resource it goes into. Either is decided by the catalog record, so it
 * works the same once the backup's own resource is gone.
 */
export async function requireRestoreAuthority(
  user: AuthenticatedUser,
  backup: BackupCatalogRecord,
  destination: BackupTarget,
  relayId: string
): Promise<void> {
  const grants = isPlatformAdmin(user) ? [] : await listUserGrants(user.id)
  if (destination.id === backup.targetId && relayId === backup.relayId) {
    if (!hasBackupPermission(user, grants, backup, "backup.restore")) {
      throw new PermissionDeniedError({
        message: "You do not have permission to restore this backup",
      })
    }
    return
  }
  if (!hasBackupPermission(user, grants, backup, "backup.download")) {
    throw new PermissionDeniedError({
      message:
        "Restoring a backup into another resource takes permission to download it",
    })
  }
  await requireBackupTargetPermission(
    user,
    relayId,
    destination,
    "backup.restore"
  )
}

// The backup as the resource it goes into has it: itself on its own Relay, or
// on another, a link of that resource's.
async function restorableBackup(
  user: AuthenticatedUser,
  backup: BackupCatalogRecord,
  relay: PersistedRelay,
  destination: BackupTarget
): Promise<BackupCatalogRecord> {
  if (relay.id === backup.relayId) return backup
  const id = await runAppEffect(
    "backups.linkForRestore",
    linkBackupEffect({
      backupId: backup.id,
      linkedBy: user.id,
      to: { relayId: relay.id, targetId: destination.id },
    })
  )
  const linked = await runAppEffect(
    "backups.getLinked",
    getBackupCatalogRecordEffect(id)
  )
  if (!linked)
    throw ResourceNotFoundError.make({
      message: "The backup was deleted",
      resource: "backup",
    })
  return linked
}

/** A snapshot, or a full backup of its kind. */
export function restorableArtifact(
  backup: Pick<BackupCatalogRecord, "artifactKind" | "backupMode">,
  full: BackupArtifactKind
): boolean {
  return backup.backupMode === "incremental"
    ? backup.artifactKind === "restic_snapshot"
    : backup.artifactKind === full
}

export async function restoreInstanceBackupHandler(
  user: AuthenticatedUser,
  data: BackupRestoreInput,
  subject: string
) {
  const backup = await runAppEffect(
    "backups.getForRestore",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (
    !backup ||
    backup.status !== "available" ||
    backup.targetKind !== "instance" ||
    !restorableArtifact(backup, "archive")
  ) {
    throw new StateConflictError({
      message: "Backup is not available for an instance restore",
    })
  }
  const destination = backupRestoreDestination(backup, data.targetId)
  const relay = await requireBackupRelay(data.relayId ?? backup.relayId)
  await requireRestoreAuthority(user, backup, destination, relay.id)
  if (data.safetyBackup) {
    await requireRelayPermission({
      instanceId: destination.id,
      permission: "backup.create",
      relayId: relay.id,
      user,
    })
  }
  const snapshot = relaySnapshotSchema.parse(
    await relayRpc(relay, "relay.snapshot", {}, 15_000, subject)
  )
  const instance = snapshot.instances.find(
    (candidate) => candidate.id === destination.id
  )
  if (!instance)
    throw ResourceNotFoundError.make({
      message: "Restore target was not found on this Relay",
      resource: "instance",
    })
  if (
    instance.observedState !== "stopped" ||
    instance.desiredState !== "stopped"
  ) {
    throw new StateConflictError({
      message: "Stop the server before restoring a backup",
    })
  }

  const restorable = await restorableBackup(user, backup, relay, destination)
  const safety = data.safetyBackup
    ? await runAppEffect(
        "backups.reserveSafety",
        reserveInstanceBackupEffect({
          backupId: randomUUID(),
          createdBy: user.id,
          name: `Before restoring ${backup.name}`.slice(0, 120),
          reason: "pre_restore",
          storageIds: [null],
          relayId: relay.id,
          requestedMaxBytes: null,
          targetId: destination.id,
          taskId: randomUUID(),
        })
      )
    : null
  return queueRestore(relay, user, subject, restorable, destination, safety)
}

export async function restoreDatabaseBackupHandler(
  user: AuthenticatedUser,
  data: BackupRestoreInput,
  subject: string
) {
  const backup = await runAppEffect(
    "backups.getForDatabaseRestore",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (
    !backup ||
    backup.status !== "available" ||
    backup.targetKind !== "database" ||
    !restorableArtifact(backup, "database_dump")
  ) {
    throw new StateConflictError({
      message: "Backup is not available for a database restore",
    })
  }
  const destination = backupRestoreDestination(backup, data.targetId)
  const relay = await requireBackupRelay(data.relayId ?? backup.relayId)
  await requireRestoreAuthority(user, backup, destination, relay.id)
  if (data.safetyBackup) {
    await requireRelayPermission({
      databaseId: destination.id,
      permission: "backup.create",
      relayId: relay.id,
      user,
    })
  }
  const records = await runAppEffect(
    "backups.databaseRestoreTarget",
    listManagedDatabaseRecordsEffect()
  )
  if (
    !records.some(
      (record) =>
        record.relayId === relay.id && record.databaseId === destination.id
    )
  ) {
    throw ResourceNotFoundError.make({
      message: "Restore target was not found on this Relay",
      resource: "instance",
    })
  }
  const restorable = await restorableBackup(user, backup, relay, destination)
  const safety = data.safetyBackup
    ? await runAppEffect(
        "backups.reserveDatabaseSafety",
        reserveDatabaseBackupEffect({
          backupId: randomUUID(),
          createdBy: user.id,
          name: `Before restoring ${backup.name}`.slice(0, 120),
          reason: "pre_restore",
          storageIds: [null],
          relayId: relay.id,
          requestedMaxBytes: null,
          targetId: destination.id,
          taskId: randomUUID(),
        })
      )
    : null
  return queueRestore(relay, user, subject, restorable, destination, safety)
}

/**
 * Restores a volume. It takes permission to restore the
 * target and to change the files of every App that uses it; the Relay
 * refuses while anything that mounts it runs.
 */
export async function restoreResourceBackupHandler(
  user: AuthenticatedUser,
  data: BackupRestoreInput,
  subject: string
) {
  const backup = await runAppEffect(
    "backups.getForResourceRestore",
    getBackupCatalogRecordEffect(data.backupId)
  )
  if (
    !backup ||
    backup.status !== "available" ||
    backup.targetKind !== "volume" ||
    !restorableArtifact(backup, "tar_archive")
  ) {
    throw new StateConflictError({
      message: "Backup is not available for a volume restore",
    })
  }
  const relay = await requireBackupRelay(data.relayId ?? backup.relayId)
  const destination = {
    ...backupRestoreDestination(backup, data.targetId),
    kind: backup.targetKind,
  }
  await requireRestoreAuthority(user, backup, destination, relay.id)
  // What uses the resource it goes into, as its Relay says now; the one it
  // was taken of may be gone.
  await requireBackupTargetRestore(user, relay, destination)
  if (data.safetyBackup) {
    await requireBackupTargetPermission(
      user,
      relay.id,
      destination,
      "backup.create"
    )
  }
  const restorable = await restorableBackup(user, backup, relay, destination)
  const safety = data.safetyBackup
    ? await runAppEffect(
        "backups.reserveResourceSafety",
        reserveResourceBackupEffect({
          backupId: randomUUID(),
          consistency: "live",
          createdBy: user.id,
          name: `Before restoring ${backup.name}`.slice(0, 120),
          reason: "pre_restore",
          relayId: relay.id,
          requestedMaxBytes: null,
          storageIds: [null],
          targetId: destination.id,
          taskId: randomUUID(),
        })
      )
    : null
  return queueRestore(relay, user, subject, restorable, destination, safety)
}

// Reserves the restore behind its safety backup, if any, and sends whichever
// goes first; the Relay's next reconciliation sends what didn't arrive.
async function queueRestore(
  relay: PersistedRelay,
  user: AuthenticatedUser,
  subject: string,
  backup: BackupCatalogRecord,
  destination: BackupTarget,
  safety: BackupDispatch | null
) {
  const restore = await runAppEffect(
    "backups.reserveRestore",
    reserveBackupRestoreEffect({
      backupId: backup.id,
      dependsOnTaskId: safety?.taskId ?? null,
      requestedBy: user.id,
      target: destination,
      taskId: randomUUID(),
    })
  )
  publishBackupChange(relay.id, backup.id)
  if (safety) publishBackupChange(relay.id, safety.backupId)
  const dispatched = await Promise.allSettled([
    dispatchBackupTask(relay, safety ?? restore, subject),
  ])
  return {
    relayAccepted: dispatched[0]?.status === "fulfilled",
    restoreTaskId: restore.taskId,
    safetyBackupId: safety?.backupId ?? null,
  }
}

export async function updateBackupLimitsHandler(
  user: AuthenticatedUser,
  data: BackupLimitsInput
) {
  const target = await requireBackupPolicyTarget(data, user)
  if (
    data.scope === "platform" &&
    !hasPlatformPermission(user, "platform.backups.manage-limits")
  ) {
    throw new PermissionDeniedError({
      message: "Platform backup limits require administrator access",
    })
  }
  // Retention deletes the backups it no longer keeps.
  if (data.target.kind !== "platform") {
    await requireBackupTargetPermission(
      user,
      data.relayId,
      data.target,
      "backup.delete"
    )
  }
  await runAppEffect(
    "backups.updateLimits",
    updateBackupLimitsEffect({
      admin: data.scope === "platform",
      quantityLimit: data.quantityLimit,
      relayId: data.relayId,
      retentionDays: data.retentionDays,
      sizeLimitBytes: data.sizeLimitBytes,
      targetId: target.id,
      targetKind: target.kind,
    })
  )
  publishBackupSettingsChange(data.relayId)
  requestBackupRetention()
  // Turning backups off, or on, decides whether scheduled ones run; the
  // update marked the target's schedules owed.
  const { deliverPendingSchedules } =
    await import("@/server/schedule-deployment.server")
  deliverPendingSchedules()
  return { updated: true }
}

export async function updateBackupExcludesHandler(
  user: AuthenticatedUser,
  data: BackupExcludesInput
) {
  const target = await requireBackupPolicyTarget(data, user)
  await runAppEffect(
    "backups.updateExcludes",
    updateBackupExcludesEffect({
      exclude: data.exclude,
      relayId: data.relayId,
      targetId: target.id,
      targetKind: target.kind,
    })
  )
  publishBackupSettingsChange(data.relayId)
  return { updated: true }
}

async function requireBackupPolicyTarget(
  input: { relayId: string; target: BackupTarget },
  user: AuthenticatedUser
): Promise<BackupTarget> {
  if (input.target.kind === "platform") {
    if (!isPlatformAdmin(user)) {
      throw new PermissionDeniedError({
        message: "Platform backup settings require administrator access",
      })
    }
    return { id: kilnInstallationId(), kind: "platform" }
  }
  await requireBackupTargetPermission(
    user,
    input.relayId,
    input.target,
    "backup.create"
  )
  return input.target
}

async function resticBackupDownload(input: {
  afterExport: boolean
  backup: BackupCatalogRecord
  expiresInSeconds: number
  format: BackupDownloadFormat | undefined
  preview: boolean
  subject: string
  user: AuthenticatedUser
}): Promise<
  | { preparing: true; taskId: string }
  | { expiresAt: string; url: string; filename?: string }
> {
  const reserved = await runAppEffect(
    "backups.reserveExport",
    reserveBackupExportEffect({
      backupId: input.backup.id,
      format: input.format,
      replaceFailed: true,
      requestedBy: input.user.id,
      requireFullTtl: !input.afterExport,
      taskId: randomUUID(),
      ttlMs: input.expiresInSeconds * 1_000,
    })
  )
  if (reserved.kind === "dispatch") {
    publishBackupChange(input.backup.relayId, input.backup.id)
    const relay = await requireBackupRelay(input.backup.relayId)
    await dispatchBackupTask(relay, reserved.dispatch, input.subject)
    return { preparing: true, taskId: reserved.dispatch.taskId }
  }
  const remainingSeconds = Math.max(
    1,
    Math.min(
      input.expiresInSeconds,
      Math.floor((reserved.expiresAt - Date.now()) / 1_000)
    )
  )
  const relay = await requireBackupRelay(input.backup.relayId)
  const download = await signLocalBackupDownload(
    relay,
    input.backup,
    reserved.filename,
    input.subject,
    remainingSeconds
  )
  if (!input.preview) return { ...download, filename: reserved.filename }
  const id = randomBytes(12).toString("base64url")
  await runAppEffect(
    "backups.downloadShares.createExport",
    createBackupDownloadShareEffect({
      artifactKind: input.backup.artifactKind,
      backupId: input.backup.id,
      backupName: input.backup.name,
      bytes: input.backup.bytes,
      checksumSha256: input.backup.checksumSha256,
      createdAt: input.backup.createdAt,
      downloadUrl: download.url,
      expiresAt: download.expiresAt,
      filename: reserved.filename,
      sharedBy: input.user.name,
      sourceName: relay.name,
      targetId: input.backup.targetId,
      targetKind: input.backup.targetKind,
      tokenHash: createHash("sha256").update(id).digest("hex"),
    })
  )
  const shareUrl = new URL(`/downloads/${id}`, kilnPublicUrl())
  return { expiresAt: download.expiresAt, url: shareUrl.toString() }
}

async function validateRequestedStorage(
  input: { storageIds: ReadonlyArray<string | null> },
  userId: string,
  platformOnly = false,
  requirePersonalStoragePermission?: () => Promise<unknown>
): Promise<void> {
  await Promise.all(
    [...new Set(input.storageIds)]
      .filter((storageId): storageId is string => storageId !== null)
      .map(async (storageId) => {
        const storage = await runAppEffect(
          "backups.loadSelectedStorage",
          loadBackupStorageEffect(storageId)
        )
        const use = backupDestinationUse(storage, {
          platformTarget: platformOnly,
          userId,
        })
        if (use === "unavailable" || use === "platform_only") {
          throw new Error(backupDestinationRefusal(use))
        }
        if (use === "personal") {
          await requirePersonalStoragePermission?.()
        }
      })
  )
}

/**
 * What one App owns or uses, to filter backups by: the volumes
 * its Compose project owns (by ID), and the Kiln volumes its configuration
 * names or, as its Relay says, its containers mount.
 */
async function appBackupFilter(
  app: { appId: string; relayId: string },
  userId: string
) {
  const [config, listing] = await Promise.all([
    runAppEffect(
      "backups.appFilter.config",
      loadAppConfigEffect(app.relayId, app.appId)
    ),
    recoverPromise(
      // Saved IDs are unioned in below, including ones the Relay hasn't imported.
      async () =>
        readAppVolumes(
          await activeRelay(app.relayId),
          { view: "app-backups", appId: app.appId, configured: [] },
          { subject: userId, timeoutMs: 10_000 }
        ),
      () => null
    ),
  ])
  const used = new Set(config ? configuredVolumeIds(config.config) : [])
  for (const volume of listing?.volumes ?? []) {
    if (
      volume.kind === "kiln" &&
      volume.id !== null &&
      volume.users.some((user) => user.appId === app.appId)
    ) {
      used.add(volume.id)
    }
  }
  return { ...app, volumeIds: [...used] }
}

async function requireBackupRelay(relayId: string): Promise<PersistedRelay> {
  return activeRelay(relayId)
}

// Backup grants live on Relays, game servers, and databases, never on one
// App; an App's backups follow the App's own permissions.
function backupReadableScopes(grants: ReadonlyArray<AccessGrant>) {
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
  }
}

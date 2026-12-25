import { randomBytes, randomUUID } from "node:crypto"
import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect, Result, Schema } from "effect"

import type {
  BackupArtifactKind,
  BackupConsistency,
  BackupCreateTaskInput,
  BackupDeleteTaskInput,
  BackupRestoreTaskInput,
  BackupTaskPhase,
  BackupTarget,
  BackupTaskStatus,
  BackupDownloadFormat,
  BackupTargetKind,
  RelayBackupTaskReport,
} from "@workspace/contracts"
import {
  backupDownloadFormats,
  backupDownloadFormatSchema,
  backupExportFilename,
  backupFailureCodeFromMessage,
  BACKUP_EXPORT_TTL_MAX_MS,
  BACKUP_EXPORT_TTL_MIN_MS,
  backupTargetSupportsIncremental,
  isArchiveCreateTaskResult,
  isResticCreateTaskResult,
  resticS3BucketSchema,
  resticS3RegionSchema,
} from "@workspace/contracts"
import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import {
  admissionLimits,
  nullableDatabaseNumber,
  safeDatabaseNumber,
  limits,
  resolveLimits,
  targetTagLimits,
  type LimitRow,
} from "@/effect/backup-limits"
import {
  backupsSinceDue,
  waitingBackups,
  type SameBackup,
  type WaitingView,
} from "@/effect/backup-overlaps"
import { stillExpired } from "@/effect/backup-retention"
import {
  visibleBackupsSql,
  type BackupReader,
} from "@/effect/backup-visibility"
import { Database } from "@/effect/database"
import { isDeadlock, retryDeadlocks } from "@/effect/database-deadlocks"
import type { DatabaseTransaction } from "@/effect/database"
import { invalidateScheduleDeploymentsEffect } from "@/effect/schedule-invalidation"
import { kilnInstallationId } from "@/effect/installation"
import {
  BackupLimitError,
  BackupStorageError,
  CredentialError,
  StateConflictError,
} from "@/effect/errors"
import {
  backupDestinationRefusal,
  backupDestinationUse,
} from "@/backups/destinations/use"
import {
  relayWorkspaceStatus,
  requireBackupStorageRoom,
} from "@/effect/workspaces"
import { databaseTable } from "@/lib/database-config"
import { grantsAllowBackup } from "@/lib/backup-target-permissions"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { betterAuthSecrets, developmentBypassEnabled } from "@/lib/environment"
import { loadResourceGrantsEffect } from "@/lib/resource-permissions"
import {
  backupObjectKey,
  isSafeResticObjectPrefix,
  RESTIC_OBJECT_PREFIX_ERROR,
  resticRepositoryObjectPrefix,
} from "@/backups/destinations/s3"

const RESTIC_REPOSITORY_PASSWORD_PURPOSE = "kiln-restic-repository-password"
// Running copy tasks untouched this long are treated as abandoned.
const BACKUP_COPY_STALE_MS = 15 * 60 * 1000
// The backups that count against a target's quantity limit.
const COUNTED_BACKUP_STATUSES = "('queued', 'running', 'available', 'deleting')"

interface BackupPolicyRow extends LimitRow {
  exclude_patterns: unknown
}

interface BackupStorageKeyRow extends RowDataPacket {
  bucket: string
  deleting: boolean | number
  enabled: boolean | number
  endpoint: string
  id: string
  object_prefix: string
  owner_user_id: string | null
  region: string
}

/**
 * The order of a backup's copies, read as `artifact`, the first being the
 * one a restore reads: the Relay's own before a bucket's, then the earliest
 * stored. Copies reserved together share a time, so their IDs decide
 * between them: without that a restore sent twice could name two copies.
 */
const backupCopyOrderSql =
  "(artifact.storage_id IS NULL) DESC, artifact.created_at ASC, artifact.id ASC"

interface BackupArtifactRow extends RowDataPacket {
  backup_id: string
  bytes: number | string | null
  checksum_sha256: string | null
  error: string | null
  error_code: string | null
  filename: string | null
  id: string
  object_key: string | null
  status: "available" | "deleted" | "deleting" | "failed" | "queued" | "running"
  storage_id: string | null
}

// A copy as the catalog lists it, with whether it waits for Hearth to see it
// in its bucket (`checkingSql`, which every catalog query selects).
interface BackupCatalogArtifactRow extends BackupArtifactRow {
  checking: number | string
}

interface BackupCopyTaskRow extends RowDataPacket {
  archive_id: string
  artifact_kind: BackupRow["artifact_kind"]
  backup_id: string
  backup_bytes: number | string | null
  backup_checksum_sha256: string | null
  destination_artifact_id: string
  destination_object_key: string
  destination_storage_id: string
  filename: string
  relay_id: string
  requested_by: string
  source_artifact_id: string
  source_bytes: number | string | null
  source_checksum_sha256: string | null
  source_object_key: string | null
  source_storage_id: string | null
  target_id: string
  target_kind: BackupRow["target_kind"]
  task_id: string
}

interface BackupUsageRow extends RowDataPacket {
  quantity_used: number | string
  size_used: number | string
}

interface BackupQuantityRow extends RowDataPacket {
  quantity_used: number | string
}

interface BackupUsageRow extends BackupQuantityRow {
  quantity_available: number | string | null
}

interface BackupRow extends RowDataPacket {
  artifact_kind:
    | "archive"
    | "database_dump"
    | "platform_bundle"
    | "restic_snapshot"
    | "tar_archive"
  backup_mode: "full" | "incremental"
  batch_id: string | null
  bytes: number | string | null
  checksum_sha256: string | null
  completed_at_ms: number | null
  consistency: BackupConsistency | null
  created_by: string | null
  created_at_ms: number
  filename: string | null
  id: string
  linked_from_backup_id: string | null
  linked_from_target_id: string | null
  /** Its old ID, from before 12-character instance IDs. */
  linked_from_legacy_id?: string | null
  name: string
  reason: "final_delete" | "manual" | "pre_restore" | "scheduled"
  relay_id: string
  object_key: string | null
  repository_id: string | null
  restic_snapshot_id: string | null
  schedule_name: string | null
  storage_id: string | null
  status: "available" | "deleted" | "deleting" | "failed" | "queued" | "running"
  target_id: string
  target_kind: BackupTargetKind
  task_error: string | null
  task_error_code: string | null
  task_bytes_completed: number | string
  task_bytes_total: number | string | null
  task_current_artifact_id: string | null
  task_current_path: string | null
  task_id: string
  task_kind: "create" | "delete" | "export" | "restore"
  task_phase: BackupTaskPhase | null
  task_started_at_ms: number | null
  task_status: "cancelled" | "failed" | "queued" | "running" | "succeeded"
  task_updated_at_ms: number
  warnings: unknown
}

interface BackupCatalogPageRow extends BackupRow {
  order_value: number | string | null
  relay_present: boolean | number
}

export interface BackupCatalogPageInput extends BackupReader {
  /**
   * Only backups of what an App owns or uses: the volumes its
   * Compose project owns, and the Kiln volumes it uses.
   */
  app?: {
    appId: string
    relayId: string
    volumeIds: ReadonlyArray<string>
  } | null
  backupId?: string
  cursor: { id: string; value: number | string | null } | null
  direction: "asc" | "desc"
  limit: number
  scope:
    | {
        kind: BackupTargetKind
        relayId: string
        targetId: string
      }
    | { kind: BackupTargetKind }
    | null
  search: string
  sort: "createdAt" | "name" | "size" | "target"
  status: "active" | "available" | "failed" | null
  userId: string
}

export interface BackupCatalogPageRecord {
  tagIds: string[]
  orderValue: number | string | null
  record: BackupCatalogRecord
  relayPresent: boolean
}

interface DispatchableBackupRow extends RowDataPacket {
  artifact_kind: BackupRow["artifact_kind"]
  backup_id: string
  backup_mode: BackupRow["backup_mode"]
  bytes: number | string | null
  batch_id: string | null
  batch_size: number | string
  checksum_sha256: string | null
  consistency: BackupConsistency | null
  create_task_id: string | null
  exclude_patterns: unknown
  export_format: string | null
  linked_from_backup_id: string | null
  linked_from_target_id: string | null
  /** Its old ID, from before 12-character instance IDs. */
  linked_from_legacy_id?: string | null
  object_key: string | null
  reason: BackupCreateTaskInput["reason"]
  repository_id: string | null
  reserved_bytes: number | string | null
  restic_snapshot_id: string | null
  storage_id: string | null
  target_id: string
  target_kind: BackupRow["target_kind"]
  task_created_at_ms: number
  task_id: string
  task_kind: "create" | "delete" | "export" | "restore"
  task_target_id: string | null
  task_target_kind: BackupRow["target_kind"] | null
}

interface KnownBackupTaskRow extends RowDataPacket {
  task_kind?: string
  task_target_kind?: string | null
  task_target_id?: string | null
  backup_target_kind?: string
  backup_target_id?: string
  backup_mode: BackupRow["backup_mode"]
  backup_status: BackupRow["status"]
  reason?: string
  repository_id?: string | null
  bytes_completed: number | string
  id: string
  relay_updated_at_ms: number | string | null
  status: BackupTaskStatus
}

interface ScheduledBackupRepositoryRow extends RowDataPacket {
  id: string
}

interface BackupTaskReconcileState {
  bytesCompleted: number
  relayUpdatedAt: number | null
  status: BackupTaskStatus
}

export interface BackupCatalogRecord {
  artifacts: Array<BackupArtifactRecord>
  artifactKind: BackupRow["artifact_kind"]
  backupMode: BackupRow["backup_mode"]
  /** The backups started with it, as an App's volumes are. */
  batchId: string | null
  bytes: number | null
  checksumSha256: string | null
  completedAt: string | null
  /** A volume: taken live, or with what uses it stopped. */
  consistency: BackupConsistency | null
  createdBy: string | null
  createdAt: string
  filename: string | null
  id: string
  /**
   * The backup and server a linked backup's archive was made as: a copied
   * game server's record of the original's archive. Null for its own.
   */
  linkedFrom: { backupId: string; targetId: string } | null
  name: string
  objectKey: string | null
  reason: BackupRow["reason"]
  relayId: string
  resticSnapshotId: string | null
  /** The schedule that took it, by its name now; null when none is known. */
  scheduleName: string | null
  status: BackupRow["status"]
  storageId: string | null
  targetId: string
  targetKind: BackupRow["target_kind"]
  taskBytesCompleted: number
  taskBytesTotal: number | null
  taskCurrentArtifactId: string | null
  taskCurrentPath: string | null
  taskError: string | null
  taskErrorCode: string | null
  taskId: string
  taskKind: BackupRow["task_kind"]
  taskPhase: BackupTaskPhase | null
  taskStartedAt: string | null
  taskStatus: BackupRow["task_status"]
  taskUpdatedAt: string
  warnings: Array<string>
}

export interface BackupArtifactRecord {
  bytes: number | null
  /** Uploaded by its Relay, and waiting for Hearth to see it in the bucket. */
  checking: boolean
  checksumSha256: string | null
  error: string | null
  errorCode: string | null
  filename: string | null
  id: string
  objectKey: string | null
  status: BackupArtifactRow["status"]
  storageId: string | null
}

export interface ClaimedBackupCopyTask {
  /** The backup the archive was made as; a linked backup shares another's. */
  archiveId: string
  artifactKind: BackupRow["artifact_kind"]
  backupId: string
  bytes: number | null
  checksumSha256: string | null
  destinationArtifactId: string
  destinationObjectKey: string
  destinationStorageId: string
  filename: string
  relayId: string
  requestedBy: string
  sourceArtifactId: string
  sourceObjectKey: string | null
  sourceStorageId: string | null
  targetId: string
  targetKind: BackupRow["target_kind"]
  taskId: string
}

export interface BackupDispatchArtifact {
  artifactId: string
  objectKey: string | null
  storageId: string | null
}

export interface BackupCreateDispatch extends Omit<
  BackupCreateTaskInput,
  "destination" | "replicas"
> {
  artifacts: Array<BackupDispatchArtifact>
  kind: "create"
  repositoryPassword?: string
}

export interface BackupDeleteDispatch extends Omit<
  BackupDeleteTaskInput,
  "destination" | "replicas"
> {
  artifacts: Array<BackupDispatchArtifact>
  createTaskId?: string
  kind: "delete"
  repositoryPassword?: string
  snapshotId?: string
}

export interface BackupRestoreDispatch {
  archive?: BackupRestoreTaskInput["archive"]
  artifactId: string
  backupId: string
  bytes?: number
  checksumSha256?: string
  kind: "restore"
  objectKey: string | null
  repositoryPassword?: string
  snapshotId?: string
  storageId: string | null
  target: BackupRestoreTaskInput["target"]
  taskId: string
}

export interface BackupExportDispatch {
  backupId: string
  format: BackupDownloadFormat
  kind: "export"
  repositoryPassword?: string
  snapshotId: string
  target: { id: string; kind: BackupTargetKind }
  taskId: string
  ttlMs: number
}

/** A queued task whose catalog record lacks what its Relay task needs. */
export interface UndispatchableBackupTask {
  backupId: string
  kind: "undispatchable"
  reason: string
  taskId: string
}

export type BackupDispatch =
  | BackupCreateDispatch
  | BackupDeleteDispatch
  | BackupExportDispatch
  | BackupRestoreDispatch

export interface BackupCreateReservation {
  artifactKind: BackupCreateTaskInput["artifactKind"]
  backupId: string
  /** Backups started together with it, as an App's are. */
  batchId?: string
  /** How many; stopped, they share one stopped window on the Relay. */
  batchSize?: number
  /** A volume's; absent is live. */
  consistency?: BackupConsistency
  createdBy: string
  /** The deletion a final-delete backup is for, which records it. */
  deletionId?: string
  exclude: ReadonlyArray<string>
  mode?: BackupCreateTaskInput["mode"]
  name: string
  /**
   * The final backup the deletion took before this one, of an App's
   * folder or one of its volumes; null or absent for its first.
   */
  previousFinalBackupId?: string | null
  reason?: BackupCreateTaskInput["reason"]
  relayId: string
  requestedMaxBytes: number | null
  storageIds: ReadonlyArray<string | null>
  targetId: string
  targetKind: BackupRow["target_kind"]
  taskId: string
}

const reserveBackupCreateEffect = Effect.fn("backups.reserveCreate")(function* (
  input: BackupCreateReservation
) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  return yield* database
    .transaction("backup_reserve", (transaction) =>
      reserveBackupCreateIn(transaction, input, now)
    )
    .pipe(retryDeadlocks)
})

/** The same backup, already waiting to start, that one asked for is given. */
export type WaitingBackup = SameBackup & { readonly kind: "waiting" }

/**
 * Reserves backups started together, as backing up an App reserves its
 * folder's and each owned volume's, in one transaction: all of them, or,
 * if any is refused, none, so no batch runs short of a member. One whose
 * same backup already waits to start is given that one instead, which keeps
 * what this one would, as far as `view` lets anyone say.
 */
export const reserveBackupBatchEffect = Effect.fn("backups.reserveBatch")(
  function* (
    inputs: ReadonlyArray<BackupCreateReservation>,
    view: WaitingView
  ) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    // One backup locks its policy, then its destinations. The batch locks
    // every member's policy first, in one order, so it never holds a
    // destination while waiting for a policy another reservation holds
    // while it waits for that destination.
    const ordered = inPolicyOrder(inputs)
    const reserve = database.transaction(
      "backup_reserve_batch",
      (transaction) =>
        Effect.gen(function* () {
          for (const input of ordered) {
            yield* lockBackupPolicy(transaction, input, now)
          }
          // Read once those are held, so of two asked for at once, the
          // second finds the first.
          const waiting = yield* waitingBackups(transaction, inputs, view)
          const reserved: Array<BackupCreateDispatch | WaitingBackup> = []
          for (const [index, input] of inputs.entries()) {
            const same = waiting[index]
            reserved.push(
              same
                ? { ...same, kind: "waiting" }
                : yield* reserveBackupCreateIn(transaction, input, now)
            )
          }
          return reserved
        })
    )
    const reserved = yield* reserve.pipe(retryDeadlocks)
    yield* Effect.annotateCurrentSpan({
      "kiln.backup.count": reserved.length,
      "kiln.backup.shared": reserved.filter(({ kind }) => kind === "waiting")
        .length,
    })
    return reserved
  }
)

function inPolicyOrder<
  TWork extends Pick<
    BackupCreateReservation,
    "relayId" | "targetId" | "targetKind"
  >,
>(work: ReadonlyArray<TWork>): ReadonlyArray<TWork> {
  const key = ({ relayId, targetId, targetKind }: TWork) =>
    [relayId, targetKind, targetId].join("\u0000")
  return [...work].sort((left, right) => key(left).localeCompare(key(right)))
}

// A target's backup policy, made if it's missing, locked for the rest of
// the transaction. The insert takes the write lock itself, so reservations
// of one target line up here. `INSERT IGNORE` would take a shared lock on a
// row that's there: two that both held it would each wait for the other to
// let go before either could write, and MySQL would end one of them.
const lockBackupPolicy = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  target: Pick<
    BackupCreateReservation,
    "exclude" | "relayId" | "targetId" | "targetKind"
  >,
  now: number
) {
  yield* transaction.execute(
    `INSERT INTO ${databaseTable("backup_policy")}
            (relay_id, target_kind, target_id, exclude_patterns, created_at,
             updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE relay_id = relay_id`,
    [
      target.relayId,
      target.targetKind,
      target.targetId,
      JSON.stringify(target.exclude),
      now,
      now,
    ]
  )
  return yield* transaction.queryRows<BackupPolicyRow>(
    `SELECT exclude_patterns, quantity_limit, size_limit_bytes,
                  admin_quantity_limit, admin_size_limit_bytes,
            retention_days, admin_retention_days
             FROM ${databaseTable("backup_policy")}
            WHERE relay_id = ? AND target_kind = ? AND target_id = ?
            FOR UPDATE`,
    [target.relayId, target.targetKind, target.targetId]
  )
})

// Reserves one backup inside a transaction the caller holds.
const reserveBackupCreateIn = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: BackupCreateReservation,
  now: number
) {
  const policies = yield* lockBackupPolicy(transaction, input, now)
  const policy = policies[0]
  if (!policy) return yield* Effect.die("Backup policy was not created")
  if (input.reason === "final_delete") {
    // A restore going into the resource, whichever backup it restores.
    const activeRestores = yield* transaction.queryRows<KnownBackupTaskRow>(
      `SELECT task.id
                 FROM ${databaseTable("backup_task")} task
                 JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
                WHERE backup.relay_id = ?
                  AND COALESCE(task.target_kind, backup.target_kind) = ?
                  AND COALESCE(task.target_id, backup.target_id) = ?
                  AND task.task_kind = 'restore'
                  AND task.status IN ('queued', 'running')
                LIMIT 1`,
      [input.relayId, input.targetKind, input.targetId]
    )
    if (activeRestores[0]) {
      return yield* BackupStorageError.make({
        code: "restore_in_progress",
        operation: "backup.finalDelete",
        reason: "Wait for the active restore before deleting this resource",
      })
    }
  } else {
    yield* refuseIfFinalDeletionInProgress(transaction, {
      operation: "backup.reserve",
      relayId: input.relayId,
      targetId: input.targetId,
      targetKind: input.targetKind,
    })
  }
  const mode =
    input.reason === "pre_restore" ||
    input.reason === "final_delete" ||
    !backupTargetSupportsIncremental(input.targetKind)
      ? "full"
      : (input.mode ?? "incremental")
  const artifactKind =
    mode === "incremental" ? "restic_snapshot" : input.artifactKind
  const requestedStorageIds = deduplicateStorageIds(input.storageIds)
  if (mode === "incremental" && requestedStorageIds.length !== 1) {
    return yield* BackupStorageError.make({
      code: "storage_unavailable",
      operation: "backup.reserve",
      reason: "Incremental backups require exactly one destination",
    })
  }
  const selectedStorageIds = requestedStorageIds
  if (selectedStorageIds.length === 0) {
    return yield* BackupStorageError.make({
      code: "storage_unavailable",
      operation: "backup.reserve",
      reason: "Choose at least one backup destination",
    })
  }
  const lockedStorage = yield* lockBackupStorageRows(
    transaction,
    selectedStorageIds.filter(
      (storageId): storageId is string => storageId !== null
    )
  )
  // The last backup of something being deleted is always kept, and Kiln's
  // own is no workspace's.
  if (
    input.reason !== "final_delete" &&
    input.targetKind !== "platform" &&
    [...lockedStorage.values()].some(({ owner_user_id }) => !owner_user_id)
  )
    yield* requireBackupStorageRoom(
      transaction,
      input.relayId,
      "backup.reserve"
    )
  const artifacts: Array<BackupDispatchArtifact> = []
  for (const storageId of selectedStorageIds) {
    const storage = storageId ? lockedStorage.get(storageId) : undefined
    if (
      storageId &&
      // Kiln's own goes only to a shared one, which the request checked.
      backupDestinationUse(
        storage ? { ...storage, ownerUserId: storage.owner_user_id } : null,
        { platformTarget: false, userId: input.createdBy }
      ) === "unavailable"
    ) {
      return yield* BackupStorageError.make({
        code: "storage_unavailable",
        operation: "backup.reserve",
        reason: "A selected backup destination is unavailable",
      })
    }
    if (mode === "incremental" && storage) {
      const incrementalLocationError = incrementalStorageLocationError(storage)
      if (incrementalLocationError) {
        return yield* BackupStorageError.make({
          code: "storage_unavailable",
          operation: "backup.reserve",
          reason: incrementalLocationError,
        })
      }
    }
    artifacts.push({
      artifactId: randomUUID(),
      objectKey:
        storage && mode !== "incremental"
          ? backupObjectKey({
              artifactKind,
              backupId: input.backupId,
              installationId: kilnInstallationId(),
              objectPrefix: storage.object_prefix,
              relayId: input.relayId,
              targetId: input.targetId,
              targetKind: input.targetKind,
            })
          : null,
      storageId,
    })
  }
  const primaryArtifact = artifacts[0]
  if (!primaryArtifact) return yield* Effect.die("Backup has no artifact")
  let repositoryId: string | null = null
  let repositoryPassword: string | undefined
  if (mode === "incremental") {
    const repository = yield* loadOrCreateBackupRepository(transaction, {
      destinationObjectPrefix: primaryArtifact.storageId
        ? (lockedStorage.get(primaryArtifact.storageId)?.object_prefix ?? "")
        : "",
      now,
      relayId: input.relayId,
      storageId: primaryArtifact.storageId,
      targetId: input.targetId,
      targetKind: input.targetKind,
    })
    repositoryId = repository.id
    repositoryPassword = repository.password
  }
  // Retention makes room by deleting older backups once this one is
  // kept, so a new backup is refused only where backups are turned off
  // (a ceiling of none), and can't outgrow all the space kept.
  // Final-deletion backups pass the owner's own limits.
  const tags = yield* targetTagLimits(
    input.targetKind,
    input.targetId,
    transaction
  )
  const { quantityLimit, sizeLimit } = admissionLimits(
    resolveLimits(limits(policy), tags),
    input.reason === "final_delete"
  )
  const reservation = yield* Effect.try({
    try: () =>
      backupReservation({
        quantityLimit,
        requestedMaxBytes: input.requestedMaxBytes,
        sizeLimit,
      }),
    catch: (cause) =>
      cause instanceof BackupLimitError
        ? cause
        : BackupStorageError.make({
            cause,
            code: "reservation_failed",
            operation: "backup.reserve",
            reason: "The backup reservation could not be calculated",
          }),
  })

  yield* transaction.execute(
    `INSERT INTO ${databaseTable("backup")}
            (id, relay_id, target_kind, target_id, storage_id, artifact_kind,
             backup_mode, reason, status, name, object_key, repository_id,
             consistency, batch_id, warnings, created_by, created_at,
             updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?,
                   'queued', ?, ?, ?, ?, ?, JSON_ARRAY(), ?, ?, ?)`,
    [
      input.backupId,
      input.relayId,
      input.targetKind,
      input.targetId,
      primaryArtifact.storageId,
      artifactKind,
      mode,
      input.reason ?? "manual",
      input.name,
      primaryArtifact.objectKey,
      repositoryId,
      input.consistency ?? null,
      input.batchId ?? null,
      input.createdBy,
      now,
      now,
    ]
  )
  for (const artifact of artifacts) {
    yield* transaction.execute(
      `INSERT INTO ${databaseTable("backup_artifact")}
              (id, backup_id, destination_key, storage_id, status, object_key,
               created_at, updated_at)
             VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
      [
        artifact.artifactId,
        input.backupId,
        mode === "incremental" ? "restic" : (artifact.storageId ?? "local"),
        artifact.storageId,
        artifact.objectKey,
        now,
        now,
      ]
    )
  }
  yield* transaction.execute(
    `INSERT INTO ${databaseTable("backup_task")}
            (id, backup_id, task_kind, status, reserved_bytes, requested_by,
             created_at, updated_at)
           VALUES (?, ?, 'create', 'queued', ?, ?, ?, ?)`,
    [
      input.taskId,
      input.backupId,
      reservation.maxBytes,
      input.createdBy,
      now,
      now,
    ]
  )
  if (input.reason === "final_delete") {
    // Recorded on its deletion in the same transaction, so the deletion
    // follows this backup by its ID and never takes two. An App's parts are
    // taken one after another, each replacing the one before, which it names.
    const recorded = input.deletionId
      ? yield* transaction.execute(
          `UPDATE ${databaseTable("resource_deletion")}
              SET backup_id = ?, status = 'backing_up', updated_at = ?
            WHERE id = ? AND relay_id = ? AND backup_id <=> ?
              AND status IN ('pending', 'backing_up')`,
          [
            input.backupId,
            now,
            input.deletionId,
            input.relayId,
            input.previousFinalBackupId ?? null,
          ]
        )
      : null
    if (!recorded || recorded.affectedRows !== 1) {
      return yield* BackupStorageError.make({
        code: "reservation_failed",
        operation: "backup.finalDelete",
        reason: "This deletion isn't waiting for a final backup",
      })
    }
  }
  return {
    artifacts,
    artifactKind,
    backupId: input.backupId,
    ...(input.consistency ? { consistency: input.consistency } : {}),
    ...stoppedBatch(input.consistency, input.batchId, input.batchSize),
    exclude: parseExcludes(policy.exclude_patterns),
    kind: "create",
    maxBytes: reservation.maxBytes,
    mode,
    reason: input.reason ?? "manual",
    ...(repositoryPassword ? { repositoryPassword } : {}),
    target: { id: input.targetId, kind: input.targetKind },
    taskId: input.taskId,
  } satisfies BackupCreateDispatch
})

export const reserveInstanceBackupEffect = Effect.fn("backups.reserve")(
  (input: {
    backupId: string
    createdBy: string
    /** The deletion a final-delete backup is for. */
    deletionId?: string
    mode?: BackupCreateTaskInput["mode"]
    name: string
    reason?: BackupCreateTaskInput["reason"]
    relayId: string
    requestedMaxBytes: number | null
    storageIds: ReadonlyArray<string | null>
    targetId: string
    taskId: string
  }) =>
    reserveBackupCreateEffect({
      ...input,
      artifactKind: "archive",
      exclude: [],
      targetKind: "instance",
    })
)

export const reserveDatabaseBackupEffect = Effect.fn("backups.reserveDatabase")(
  (input: {
    backupId: string
    createdBy: string
    /** The deletion a final-delete backup is for. */
    deletionId?: string
    mode?: BackupCreateTaskInput["mode"]
    name: string
    reason?: BackupCreateTaskInput["reason"]
    relayId: string
    requestedMaxBytes: number | null
    storageIds: ReadonlyArray<string | null>
    targetId: string
    taskId: string
  }) =>
    reserveBackupCreateEffect({
      ...input,
      artifactKind: "database_dump",
      exclude: [],
      targetKind: "database",
    })
)

/**
 * Reserves a full backup of a volume, archived through Docker on its Relay,
 * live or with what uses it stopped.
 */
export const reserveResourceBackupEffect = Effect.fn("backups.reserveResource")(
  (input: {
    backupId: string
    batchId?: string
    batchSize?: number
    consistency: BackupConsistency
    createdBy: string
    /** The deletion a final-delete backup is for. */
    deletionId?: string
    name: string
    /** The final backup of the same deletion before this one. */
    previousFinalBackupId?: string | null
    reason?: BackupCreateTaskInput["reason"]
    relayId: string
    requestedMaxBytes: number | null
    storageIds: ReadonlyArray<string | null>
    targetId: string
    taskId: string
  }) =>
    reserveBackupCreateEffect({
      ...input,
      artifactKind: "tar_archive",
      targetKind: "volume",
      exclude: [],
      mode: "full",
    })
)

// Whether someone may still download a target's backups, as sending them to
// a destination of their own takes. An account that's turned off for a while
// keeps its schedules, since nothing says when it's back.
const mayDownloadBackups = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  userId: string,
  target: { id: string; kind: BackupTargetKind; relayId: string }
) {
  const [person] = yield* transaction.queryRows<
    {
      role: string | null
      status: string
      statusExpiresAt: Date | null
    } & RowDataPacket
  >(
    `SELECT role, status, statusExpiresAt FROM ${databaseTable("user")}
      WHERE id = ?`,
    [userId]
  )
  if (!person) {
    return userId === developmentBypassUserId && developmentBypassEnabled()
  }
  if (person.status === "disabled" && !person.statusExpiresAt) return false
  if (person.role === "admin") return true
  const grants = yield* loadResourceGrantsEffect(
    userId,
    target.relayId,
    transaction
  )
  return grantsAllowBackup(grants, target, "backup.download")
})

/**
 * Whether one target's scheduled backup may run, decided as a manual
 * backup's reservation decides it: not while the target is being deleted,
 * not where backups are turned off for it (a quantity or size ceiling of
 * none), and only to a destination that's enabled, not being deleted, and
 * shared or the schedule owner's, while they may download what it backs up.
 * The Relay runs scheduled backups on its own, so Hearth decides this when it
 * sends the schedule, and sends it again when any of it changes
 * (`invalidateScheduleDeploymentsEffect`, and `oweChangedAccess` for the
 * owner's access). Also the most an admitted one may write. Whether the
 * Relay's workspace has room isn't decided here: that changes with every
 * backup, so it's asked as a full one is taken
 * (`reserveScheduledBucketBackupsEffect`).
 */
export const scheduledBackupAdmissionEffect = Effect.fn(
  "backups.scheduledAdmission"
)(function* (input: {
  mode: "full" | "incremental"
  /** Who owns the schedule; a personal destination must be theirs. */
  owner: string | null
  relayId: string
  storageId: string | null
  targetId: string
  targetKind: BackupTargetKind
}) {
  const database = yield* Database
  const admitted = (maxBytes: number | null) => ({ maxBytes, refusal: null })
  const refused = (refusal: string) => ({ maxBytes: null, refusal })
  return yield* database.transaction(
    "backup_scheduled_admission",
    (transaction) =>
      Effect.gen(function* () {
        const deleting = yield* Effect.result(
          refuseIfFinalDeletionInProgress(transaction, {
            operation: "backup.scheduled",
            relayId: input.relayId,
            targetId: input.targetId,
            targetKind: input.targetKind,
          })
        )
        if (Result.isFailure(deleting)) {
          return refused("it's being permanently deleted")
        }
        const [policy] = yield* transaction.queryRows<BackupPolicyRow>(
          `SELECT quantity_limit, size_limit_bytes, admin_quantity_limit,
                  admin_size_limit_bytes
             FROM ${databaseTable("backup_policy")}
            WHERE relay_id = ? AND target_kind = ? AND target_id = ?`,
          [input.relayId, input.targetKind, input.targetId]
        )
        const tags = yield* targetTagLimits(
          input.targetKind,
          input.targetId,
          transaction
        )
        const { quantityLimit, sizeLimit } = admissionLimits(
          resolveLimits(limits(policy), tags)
        )
        if (quantityLimit === 0 || sizeLimit === 0) {
          return refused("backups are turned off for it")
        }
        if (input.storageId) {
          const storage = (yield* lockBackupStorageRows(transaction, [
            input.storageId,
          ])).get(input.storageId)
          if (!storage) return refused("its backup destination is gone")
          if (!storage.enabled) {
            return refused("its backup destination is disabled")
          }
          if (storage.deleting) {
            return refused("its backup destination is being deleted")
          }
          if (
            storage.owner_user_id !== null &&
            storage.owner_user_id !== input.owner
          ) {
            return refused(
              "its backup destination is someone else's personal one"
            )
          }
          if (
            storage.owner_user_id !== null &&
            !(yield* mayDownloadBackups(transaction, storage.owner_user_id, {
              id: input.targetId,
              kind: input.targetKind,
              relayId: input.relayId,
            }))
          ) {
            return refused(
              "its backup destination belongs to someone who can no longer download its backups"
            )
          }
          if (input.mode === "incremental") {
            const locationError = incrementalStorageLocationError(storage)
            if (locationError) return refused(locationError)
          }
        }
        return admitted(sizeLimit)
      })
  )
})

/**
 * A Relay reported a backup Hearth won't catalog: one of its IDs is already
 * another backup's. Ends the transaction so none of its rows is kept.
 */
class ReportedBackupRefused extends Schema.TaggedError<ReportedBackupRefused>()(
  "ReportedBackupRefused",
  {}
) {}

// Whether Hearth knows the game server or database a Relay reports backing
// up to be another Relay's: a server's ID is bound to its Relay in the
// instance directory, and a database is Hearth's own record. One Hearth
// doesn't know is taken as the Relay's, as are volumes and the platform,
// which Hearth doesn't record per Relay (a volume a Compose file names is
// known only from its Relay).
const targetOfAnotherRelay = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  relayId: string,
  target: { id: string; kind: BackupTargetKind }
) {
  if (target.kind !== "instance" && target.kind !== "database") return false
  const rows = yield* transaction.queryRows<RowDataPacket>(
    target.kind === "instance"
      ? `SELECT 1 FROM ${databaseTable("instance_id")}
          WHERE id = ? AND (kind <> 'server' OR relay_id <> ?) LIMIT 1`
      : `SELECT 1 FROM ${databaseTable("database")}
          WHERE database_id = ? AND relay_id <> ? LIMIT 1`,
    [target.id, relayId]
  )
  return rows.length > 0
})

// Answers whether it cataloged one.
const adoptScheduledBackupTask = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  relayId: string,
  task: RelayBackupTaskReport,
  now: number
) {
  if (
    task.kind !== "create" ||
    task.input.kind !== "create" ||
    task.input.reason !== "scheduled"
  ) {
    return false
  }
  const input = task.input
  const catalog = input.catalog
  const artifactId = input.destination.artifactId
  if (!catalog || !artifactId) return false
  if (yield* targetOfAnotherRelay(transaction, relayId, input.target)) {
    return false
  }
  // A full backup a Relay made on its own is on its own disk. One to a
  // bucket is Hearth's to take (`reserveScheduledBucketBackupsEffect`), so
  // a Relay reporting one is either from before that, made with keys it no
  // longer has, or naming an object Hearth never chose; recorded, Hearth
  // would sign restores and deletes of whatever object it named. Neither is
  // taken, and nothing a Relay says of a bucket is.
  if (input.mode === "full" && input.destination.kind !== "local") return false
  // An incremental one names the repository Hearth sent with its schedule;
  // one from before that is found by its target and destination. Without
  // its repository's password a snapshot can't be restored, so one whose
  // repository is gone is cataloged as failed, not left out.
  const repositoryRows =
    input.mode === "incremental"
      ? catalog.repositoryId
        ? yield* transaction.queryRows<ScheduledBackupRepositoryRow>(
            `SELECT id
               FROM ${databaseTable("backup_repository")}
              WHERE id = ? AND relay_id = ? AND target_kind = ?
                AND target_id = ?
              LIMIT 1
              FOR UPDATE`,
            [catalog.repositoryId, relayId, input.target.kind, input.target.id]
          )
        : yield* transaction.queryRows<ScheduledBackupRepositoryRow>(
            `SELECT id
               FROM ${databaseTable("backup_repository")}
              WHERE relay_id = ? AND target_kind = ? AND target_id = ?
                AND storage_key = ?
              LIMIT 1
              FOR UPDATE`,
            [
              relayId,
              input.target.kind,
              input.target.id,
              catalog.storageId ?? "local",
            ]
          )
      : []
  const repositoryId = repositoryRows[0]?.id ?? null
  const orphaned = input.mode === "incremental" && !repositoryId
  const cataloged = yield* catalogScheduledBackup(transaction, {
    artifactId,
    artifactKind: input.artifactKind,
    backupId: input.backupId,
    // An App's scheduled backups are cataloged as one batch, live or
    // stopped, as its manual ones are.
    batchId: catalog.batchId ?? input.batch?.id ?? null,
    // A volume's is live or stopped; a database's says so only when it
    // was dumped in a stopped batch.
    consistency:
      input.target.kind === "volume"
        ? (input.consistency ?? "live")
        : (input.consistency ?? null),
    createdAt: task.createdAt,
    error: orphaned
      ? "Its repository was gone when it finished, so it can't be restored"
      : null,
    maxBytes: input.maxBytes,
    mode: input.mode,
    name: catalog.name,
    now,
    objectKey: null,
    relayId,
    repositoryId,
    scheduleId: catalog.scheduleId ?? null,
    // A full one is on the Relay's disk, whatever the Relay says.
    storageId: input.mode === "full" ? null : catalog.storageId,
    targetId: input.target.id,
    targetKind: input.target.kind,
    taskId: input.taskId,
  })
  // Its own task wasn't found on this Relay, so any of its IDs already
  // held is another backup's, a Relay's own or not. Nothing of it is kept:
  // a row put beside another backup's would be read as part of that one.
  if (cataloged !== "new") return yield* new ReportedBackupRefused()
  return true
})

// A scheduled backup's catalog rows: the backup, its one copy, and the
// task that makes it. Answers "new" when it made all three, "held" when
// all three were already there, and "mixed" when some of its IDs were
// already taken and others weren't, which only rows of another backup
// make so.
const catalogScheduledBackup = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  backup: {
    artifactId: string
    artifactKind: BackupArtifactKind
    backupId: string
    batchId: string | null
    consistency: BackupConsistency | null
    createdAt: number
    /** Why it's cataloged as failed, when it is. */
    error: string | null
    maxBytes: number | null
    mode: "full" | "incremental"
    name: string
    now: number
    objectKey: string | null
    relayId: string
    repositoryId: string | null
    scheduleId: string | null
    storageId: string | null
    targetId: string
    targetKind: BackupTargetKind
    taskId: string
  }
) {
  const status = backup.error === null ? "queued" : "failed"
  const made = yield* transaction.execute(
    `INSERT IGNORE INTO ${databaseTable("backup")}
      (id, relay_id, target_kind, target_id, storage_id, artifact_kind,
       backup_mode, reason, status, name, object_key, repository_id,
       consistency, batch_id, schedule_id, warnings, created_by, created_at,
       updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?,
             JSON_ARRAY(), NULL, ?, ?)`,
    [
      backup.backupId,
      backup.relayId,
      backup.targetKind,
      backup.targetId,
      backup.storageId,
      backup.artifactKind,
      backup.mode,
      status,
      backup.name,
      backup.objectKey,
      backup.repositoryId,
      backup.consistency,
      backup.batchId,
      backup.scheduleId,
      backup.createdAt,
      backup.now,
    ]
  )
  const madeArtifact = yield* transaction.execute(
    `INSERT IGNORE INTO ${databaseTable("backup_artifact")}
      (id, backup_id, destination_key, storage_id, status, object_key,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      backup.artifactId,
      backup.backupId,
      backup.mode === "incremental" ? "restic" : (backup.storageId ?? "local"),
      backup.storageId,
      status,
      backup.objectKey,
      backup.createdAt,
      backup.now,
    ]
  )
  const madeTask = yield* transaction.execute(
    `INSERT IGNORE INTO ${databaseTable("backup_task")}
      (id, backup_id, task_kind, status, reserved_bytes, requested_by,
       error, created_at, updated_at)
     VALUES (?, ?, 'create', ?, ?, NULL, ?, ?, ?)`,
    [
      backup.taskId,
      backup.backupId,
      status,
      backup.maxBytes,
      backup.error,
      backup.createdAt,
      backup.now,
    ]
  )
  const rows = [made, madeArtifact, madeTask].map(
    ({ affectedRows }) => affectedRows > 0
  )
  return rows.every(Boolean)
    ? ("new" as const)
    : rows.some(Boolean)
      ? ("mixed" as const)
      : ("held" as const)
})

/**
 * Catalogs the full backups one run of a schedule's step sends to a bucket,
 * for Hearth to send their tasks as it sends a manual backup's: it holds
 * the bucket's keys, so the Relay asks it to take them rather than making
 * them itself. Where each goes is Hearth's to say, from the destination its
 * schedule names. One whose same backup already waits, or started since the
 * step was due, is given that one instead, unless it's to share none. Asked
 * again for the same run, as each target of a batch asks, it changes nothing.
 * Answers the backups it made, which only the ask that made them sends, and
 * for each asked for the one it shares, or null.
 */
export const reserveScheduledBucketBackupsEffect = Effect.fn(
  "backups.reserveScheduledBucket"
)(function* (input: {
  backups: ReadonlyArray<{
    artifactId: string
    artifactKind: BackupArtifactKind
    backupId: string
    batchId: string | null
    consistency: BackupConsistency | null
    maxBytes: number | null
    name: string
    targetId: string
    targetKind: BackupTargetKind
    taskId: string
  }>
  relayId: string
  scheduleId: string
  /** When the step was due, or null to share none. */
  shareSince: number | null
  storageId: string
}) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const asked = input.backups.map((backup) => ({
    consistency: backup.consistency ?? undefined,
    exclude: [],
    mode: "full" as const,
    relayId: input.relayId,
    storageIds: [input.storageId],
    targetId: backup.targetId,
    targetKind: backup.targetKind,
  }))
  const reserve = database.transaction(
    "backup_reserve_scheduled_bucket",
    (transaction) =>
      Effect.gen(function* () {
        // As a manual run's are locked (`reserveBackupBatchEffect`), so of
        // two asked for at once, the second finds the first.
        for (const work of inPolicyOrder(asked)) {
          yield* lockBackupPolicy(transaction, work, now)
        }
        const storage = (yield* lockBackupStorageRows(transaction, [
          input.storageId,
        ])).get(input.storageId)
        if (!storage || !storage.enabled || storage.deleting) {
          return yield* BackupStorageError.make({
            code: "storage_unavailable",
            operation: "backup.reserveScheduled",
            reason: "The backup destination is unavailable",
          })
        }
        const held = new Set(
          (yield* transaction.queryRows<{ id: string } & RowDataPacket>(
            `SELECT id FROM ${databaseTable("backup")}
              WHERE id IN (${input.backups.map(() => "?").join(", ")})`,
            input.backups.map(({ backupId }) => backupId)
          )).map(({ id }) => id)
        )
        // What an earlier ask of this run made stays its own: each of a live
        // batch, but a stopped one whole.
        const wholeBatchHeld = input.backups.some(
          ({ backupId, consistency }) =>
            consistency === "stopped" && held.has(backupId)
        )
        const same =
          input.shareSince === null || wholeBatchHeld
            ? []
            : yield* backupsSinceDue(transaction, asked, input.shareSince)
        const shared = input.backups.map(({ backupId }, index) =>
          held.has(backupId) ? null : (same[index] ?? null)
        )
        // Only what this ask makes takes room, so one asked again for a run
        // it already took isn't refused what it has.
        if (
          !storage.owner_user_id &&
          input.backups.some(
            ({ backupId, targetKind }, index) =>
              targetKind !== "platform" && !held.has(backupId) && !shared[index]
          )
        ) {
          yield* requireBackupStorageRoom(
            transaction,
            input.relayId,
            "backup.reserveScheduled"
          )
        }
        const made: Array<string> = []
        for (const [index, backup] of input.backups.entries()) {
          if (shared[index]) continue
          const objectKey = backupObjectKey({
            artifactKind: backup.artifactKind,
            backupId: backup.backupId,
            installationId: kilnInstallationId(),
            objectPrefix: storage.object_prefix,
            relayId: input.relayId,
            targetId: backup.targetId,
            targetKind: backup.targetKind,
          })
          const cataloged = yield* catalogScheduledBackup(transaction, {
            ...backup,
            createdAt: now,
            error: null,
            mode: "full",
            now,
            objectKey,
            relayId: input.relayId,
            repositoryId: null,
            scheduleId: input.scheduleId,
            storageId: input.storageId,
          })
          if (cataloged === "new") made.push(backup.backupId)
          // Some of its IDs taken and some not is another backup's rows,
          // never this one's cataloged before.
          if (cataloged === "mixed") {
            return yield* BackupStorageError.make({
              code: "reservation_failed",
              operation: "backup.reserveScheduled",
              reason: "Another backup already has this scheduled backup's ID",
            })
          }
          // Its IDs are the run's own, so rows already holding them are
          // this backup's, cataloged before: a full backup of this target to
          // this destination, at the object Hearth chooses for it, with its
          // own task and copy. Anything else holding one is refused rather
          // than passed off as this backup: it would answer "taken" for a
          // copy that never goes there, or have Hearth sign an object it
          // didn't choose, as one a Relay reported before this release.
          const [held] = yield* transaction.queryRows<
            {
              artifact_object_key: string | null
              batch_id: string | null
              consistency: string | null
              object_key: string | null
              reason: string
              relay_id: string
              target_id: string
              target_kind: string
            } & RowDataPacket
          >(
            `SELECT backup.relay_id, backup.target_kind, backup.target_id,
                    backup.reason, backup.object_key, backup.batch_id,
                    backup.consistency,
                    artifact.object_key AS artifact_object_key
               FROM ${databaseTable("backup")} backup
               JOIN ${databaseTable("backup_task")} task
                 ON task.backup_id = backup.id AND task.id = ?
               JOIN ${databaseTable("backup_artifact")} artifact
                 ON artifact.backup_id = backup.id AND artifact.id = ?
                AND artifact.storage_id <=> backup.storage_id
              WHERE backup.id = ? AND backup.backup_mode = 'full'
                AND backup.storage_id <=> ?`,
            [
              backup.taskId,
              backup.artifactId,
              backup.backupId,
              input.storageId,
            ]
          )
          // Compared here, byte for byte: the columns' collation ignores
          // case, and a bucket doesn't.
          if (
            held?.object_key !== objectKey ||
            held.artifact_object_key !== objectKey ||
            held.relay_id !== input.relayId ||
            held.target_kind !== backup.targetKind ||
            held.target_id !== backup.targetId ||
            held.reason !== "scheduled" ||
            // Asked again as part of another batch than it was taken in,
            // its batch would be split.
            held.batch_id !== backup.batchId ||
            held.consistency !== backup.consistency
          ) {
            return yield* BackupStorageError.make({
              code: "reservation_failed",
              operation: "backup.reserveScheduled",
              reason: "Another backup already has this scheduled backup's ID",
            })
          }
        }
        return { made, shared }
      })
  )
  return yield* reserve.pipe(retryDeadlocks)
})

// One artifact's part in a delete the Relay reported: gone, or kept as
// valid as it was, with why it wasn't deleted.
const applyDeleteOutcome = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    at: number
    backupId: string
    now: number
    outcome: {
      artifactId: string
      error: string | null
      errorCode?: string | null
      status: string
    }
  }
) {
  const deleted = input.outcome.status === "deleted"
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup_artifact")}
        SET status = CASE
              WHEN ? THEN 'deleted'
              WHEN status = 'deleting' THEN 'available'
              ELSE status
            END,
            error = ?, error_code = ?,
            deleted_at = CASE WHEN ? THEN ? ELSE deleted_at END,
            updated_at = ?
      WHERE id = ? AND backup_id = ?`,
    [
      deleted,
      input.outcome.error,
      input.outcome.errorCode ?? null,
      deleted,
      input.at,
      input.now,
      input.outcome.artifactId,
      input.backupId,
    ]
  )
})

// The copies of a backup Hearth made itself, to another destination, are
// the copy's to report, never its create's: a create's report changes only
// the artifacts it was sent to make. Takes the backup's ID.
const notACopy = `id NOT IN (
  SELECT destination_artifact_id FROM ${databaseTable("backup_copy_task")}
   WHERE backup_id = ?)`

/**
 * How long Hearth gives itself to see a full backup's bucket copy in the
 * bucket, from when the copy first waits to be seen, by Hearth's clock.
 */
export const BUCKET_COPY_SEEN_WITHIN_MS = 60 * 60_000

// Whether a copy waits for Hearth to see it in its bucket, as a column:
// uploaded by its Relay (`seen_by` is set then), not yet settled, and not one
// Hearth's copy worker is making. Takes the artifact table's name or alias.
const checkingSql = (artifact: string) => `(${artifact}.status = 'running'
  AND ${artifact}.storage_id IS NOT NULL AND ${artifact}.completed_at IS NULL
  AND ${artifact}.seen_by IS NOT NULL
  AND ${artifact}.id NOT IN (
    SELECT destination_artifact_id FROM ${databaseTable("backup_copy_task")}
  )) AS checking`

// A copy a delete has taken, or is taking: no report of its create brings
// it back.
const notDeleted = "status NOT IN ('deleted', 'deleting')"

// Ends every copy of a backup still waiting for Hearth to see it in its
// bucket, as failed, once a delete of the backup has been asked for: the
// delete may remove the object, even one its Relay then reports failed, so
// nothing Hearth sees of it after counts. The copy stays listed, so a
// delete still removes its object.
const endWaitingCopies = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: { backupId: string; now: number }
) {
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup_artifact")}
        SET status = 'failed', error = ?, error_code = 'bucket_copy_unseen',
            completed_at = ?, check_after = NULL, updated_at = ?
      WHERE backup_id = ? AND status = 'running' AND storage_id IS NOT NULL
        AND completed_at IS NULL AND seen_by IS NOT NULL AND ${notACopy}`,
    [
      "Its backup was deleted before Hearth saw this copy in the bucket",
      input.now,
      input.now,
      input.backupId,
      input.backupId,
    ]
  )
})

// What a backup is by its copies: available while one is, running while a
// bucket copy still waits for Hearth to see it, failed once none can be.
const backupStatusFromCopies = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  backupId: string
) {
  const [copies] = yield* transaction.queryRows<
    RowDataPacket & { available: number | string; waiting: number | string }
  >(
    `SELECT COALESCE(SUM(status = 'available'), 0) AS available,
            COALESCE(SUM(status = 'running' AND storage_id IS NOT NULL
              AND completed_at IS NULL AND seen_by IS NOT NULL
              AND ${notACopy}), 0) AS waiting
       FROM ${databaseTable("backup_artifact")}
      WHERE backup_id = ?`,
    [backupId, backupId]
  )
  return Number(copies?.available ?? 0) > 0
    ? ("available" as const)
    : Number(copies?.waiting ?? 0) > 0
      ? ("running" as const)
      : ("failed" as const)
})

/**
 * Applies what a Relay reports of one of its backup tasks to Hearth's
 * records. `relayId` is the Relay the report came from, as its connection
 * says: a report reaches only a task of a backup on that Relay, and only as
 * the kind of task Hearth has it as. Hearth sends a backup's tasks to its
 * own Relay alone, so no other Relay reports one honestly.
 */
export const reconcileBackupTaskEffect = Effect.fn("backups.reconcile")(
  function* (task: RelayBackupTaskReport, relayId: string) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    let changed = false
    const knownTaskOnRelay = (transaction: DatabaseTransaction) =>
      transaction.queryRows<KnownBackupTaskRow>(
        `SELECT task.id, task.status, task.bytes_completed,
                backup.status AS backup_status, backup.backup_mode,
                backup.repository_id, backup.reason, task.task_kind,
                task.relay_updated_at_ms,
                task.target_kind AS task_target_kind,
                task.target_id AS task_target_id,
                backup.target_kind AS backup_target_kind,
                backup.target_id AS backup_target_id
           FROM ${databaseTable("backup_task")} task
           JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
          WHERE task.id = ? AND task.backup_id = ? AND backup.relay_id = ?
          FOR UPDATE`,
        [task.taskId, task.backupId, relayId]
      )
    yield* database.transaction("backup_reconcile", (transaction) =>
      Effect.gen(function* () {
        let knownTask = (yield* knownTaskOnRelay(transaction))[0]
        if (!knownTask) {
          // Only one it cataloged is news: one it leaves out, as a bucket
          // backup from before this release, is reported again each pass.
          changed = yield* adoptScheduledBackupTask(
            transaction,
            relayId,
            task,
            now
          )
          knownTask = (yield* knownTaskOnRelay(transaction))[0]
        }
        if (!knownTask) return
        // What the task is, and so what its report may change, is Hearth's
        // record of it, not the report's: a delete reported for a create
        // would otherwise delete the backup, and a snapshot reported for a
        // full backup would be recorded as one.
        if (knownTask.task_kind !== task.kind) return
        // And it names the resource Hearth sent it for, as the task was
        // dispatched: a restore's destination, or the backup's own target.
        // A failure with no result is the exception: the Relay could report
        // it under the right target anyway, and one whose journal row it
        // couldn't read names none it knows, yet must still end the task.
        const sentFor = {
          id: knownTask.task_target_id ?? knownTask.backup_target_id,
          kind: knownTask.task_target_kind ?? knownTask.backup_target_kind,
        }
        if (
          (task.input.target.id !== sentFor.id ||
            task.input.target.kind !== sentFor.kind) &&
          !(task.status === "failed" && task.result === null)
        ) {
          return
        }
        if (
          task.kind === "create" &&
          task.status === "succeeded" &&
          task.result &&
          (knownTask.backup_mode === "incremental"
            ? !isResticCreateTaskResult(task.result)
            : !isArchiveCreateTaskResult(task.result))
        ) {
          return
        }
        // A scheduled snapshot whose repository was gone when it was
        // cataloged stays failed: it can't be restored, whatever the Relay
        // says of it.
        if (
          knownTask.task_kind === "create" &&
          knownTask.reason === "scheduled" &&
          knownTask.backup_mode === "incremental" &&
          !knownTask.repository_id
        ) {
          return
        }
        // A full backup's create its Relay reported succeeded is settled:
        // every copy comes from the one archive that report described, so
        // no later report of the task, however new, changes its size, its
        // checksum or its copies. A failure or cancel Hearth recorded itself
        // never says succeeded, and still gives way to the Relay's success.
        if (
          knownTask.task_kind === "create" &&
          knownTask.backup_mode === "full" &&
          knownTask.status === "succeeded" &&
          knownTask.relay_updated_at_ms !== null
        ) {
          return
        }
        if (
          !shouldApplyRelayBackupTaskSnapshot(
            {
              bytesCompleted: safeDatabaseNumber(
                knownTask.bytes_completed,
                "backup task progress"
              ),
              relayUpdatedAt: nullableDatabaseNumber(
                knownTask.relay_updated_at_ms,
                "Relay backup task update time"
              ),
              status: knownTask.status,
            },
            task
          )
        ) {
          return
        }
        changed = true
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup_task")}
              SET status = ?, bytes_completed = ?, bytes_total = ?,
                  phase = ?, current_artifact_id = ?, current_path = ?, error = ?,
                  error_code = ?, started_at = ?, finished_at = ?,
                  relay_updated_at_ms = ?,
                  updated_at = ?
            WHERE id = ? AND backup_id = ?`,
          [
            task.status,
            task.bytesCompleted,
            task.bytesTotal,
            task.phase,
            task.currentArtifactId,
            task.currentPath,
            task.error,
            task.errorCode ?? null,
            task.startedAt,
            task.finishedAt,
            task.updatedAt,
            now,
            task.taskId,
            task.backupId,
          ]
        )
        if (task.kind === "delete") {
          // Once deleted, a backup stays deleted whatever an older or retried
          // delete task reports afterwards.
          if (knownTask.backup_status === "deleted") return
          const active = task.status === "queued" || task.status === "running"
          const outcomes =
            task.result && !("bytes" in task.result)
              ? (task.result.artifacts ?? [])
              : []
          if (active) {
            yield* transaction.execute(
              `UPDATE ${databaseTable("backup")}
                  SET status = 'deleting', updated_at = ?
                WHERE id = ?`,
              [now, task.backupId]
            )
            yield* transaction.execute(
              `UPDATE ${databaseTable("backup_artifact")}
                  SET status = 'available', updated_at = ?
                WHERE backup_id = ? AND status = 'deleting'`,
              [now, task.backupId]
            )
            // Only a complete copy shows as being deleted, so one that
            // failed being made never comes back as available.
            if (task.currentArtifactId) {
              yield* transaction.execute(
                `UPDATE ${databaseTable("backup_artifact")}
                    SET status = 'deleting', error = NULL, error_code = NULL,
                        updated_at = ?
                  WHERE id = ? AND backup_id = ? AND status = 'available'`,
                [now, task.currentArtifactId, task.backupId]
              )
            }
            for (const outcome of outcomes) {
              yield* applyDeleteOutcome(transaction, {
                at: task.updatedAt,
                backupId: task.backupId,
                now,
                outcome,
              })
            }
          } else if (task.status === "succeeded") {
            // A forgotten restic snapshot leaves nothing behind in any of
            // the backup's artifacts, whichever one the Relay reported.
            if (
              outcomes.length === 0 ||
              knownTask.backup_mode === "incremental"
            ) {
              yield* transaction.execute(
                `UPDATE ${databaseTable("backup_artifact")}
                    SET status = 'deleted', deleted_at = ?, updated_at = ?
                  WHERE backup_id = ?`,
                [task.finishedAt ?? now, now, task.backupId]
              )
            } else {
              for (const outcome of outcomes) {
                yield* applyDeleteOutcome(transaction, {
                  at: task.finishedAt ?? now,
                  backupId: task.backupId,
                  now,
                  outcome,
                })
              }
            }
            // What a delete left behind keeps the backup: available while a
            // complete copy remains, failed while only failed ones do.
            const [remaining] = yield* transaction.queryRows<
              RowDataPacket & {
                available: number | string
                kept: number | string
              }
            >(
              `SELECT COUNT(*) AS kept,
                      COALESCE(SUM(status IN ('available', 'deleting')), 0) AS available
                 FROM ${databaseTable("backup_artifact")}
                WHERE backup_id = ? AND status <> 'deleted'`,
              [task.backupId]
            )
            const status =
              Number(remaining?.available ?? 0) > 0
                ? "available"
                : Number(remaining?.kept ?? 0) > 0
                  ? "failed"
                  : "deleted"
            yield* transaction.execute(
              `UPDATE ${databaseTable("backup_artifact")}
                  SET status = 'available', updated_at = ?
                WHERE backup_id = ? AND status = 'deleting'`,
              [now, task.backupId]
            )
            yield* transaction.execute(
              `UPDATE ${databaseTable("backup")}
                  SET status = ?,
                      deleted_at = CASE WHEN ? = 'deleted'
                        THEN ? ELSE NULL END,
                      updated_at = ?
                WHERE id = ?`,
              [status, status, task.finishedAt ?? now, now, task.backupId]
            )
            if (status === "deleted")
              yield* removeBackupTags(transaction, task.backupId)
          } else if (task.status === "failed" || task.status === "cancelled") {
            yield* restoreStatusAfterFailedDelete(transaction, {
              backupId: task.backupId,
              code: task.errorCode ?? null,
              now,
              reason: task.error,
            })
          }
          return
        }
        if (task.kind !== "create") return
        if (knownTask.backup_status === "deleted") return
        // Being deleted: what the create made is still recorded, so a delete
        // that doesn't finish leaves a backup as valid as its create made
        // it, but the backup stays deleting.
        const deleting = knownTask.backup_status === "deleting"
        if (task.status === "queued" || task.status === "running") {
          if (deleting) return
          yield* transaction.execute(
            `UPDATE ${databaseTable("backup")}
                SET status = ?, started_at = COALESCE(started_at, ?),
                    updated_at = ?
              WHERE id = ?`,
            [task.status, task.startedAt, now, task.backupId]
          )
          yield* transaction.execute(
            `UPDATE ${databaseTable("backup_artifact")}
                SET status = ?, updated_at = ?
              WHERE backup_id = ? AND status IN ('queued', 'running')
                AND ${notACopy}`,
            [task.status, now, task.backupId, task.backupId]
          )
          return
        }
        if (
          task.status === "succeeded" &&
          task.result &&
          (isResticCreateTaskResult(task.result) ||
            isArchiveCreateTaskResult(task.result))
        ) {
          const resticResult = isResticCreateTaskResult(task.result)
            ? task.result
            : null
          const archiveResult = isArchiveCreateTaskResult(task.result)
            ? task.result
            : null
          if (!resticResult && !archiveResult) return
          const filename = archiveResult?.filename ?? null
          const checksum = archiveResult?.checksumSha256 ?? null
          const snapshotId = resticResult?.snapshotId ?? null
          // A restic snapshot is one copy of the data, so every artifact of an
          // incremental backup shares its outcome.
          const outcomes =
            knownTask.backup_mode === "incremental"
              ? []
              : (task.result.artifacts ?? [])
          // A full backup's copy in a bucket waits, as running, for Hearth
          // to see it there (`checkBucketCopiesEffect`): it counts once Hearth
          // has.
          const full = knownTask.backup_mode === "full"
          if (outcomes.length === 0) {
            yield* transaction.execute(
              `UPDATE ${databaseTable("backup_artifact")}
                  SET status = CASE WHEN ? AND storage_id IS NOT NULL
                                 THEN 'running' ELSE 'available' END,
                      filename = ?, bytes = ?,
                      checksum_sha256 = ?, error = NULL, error_code = NULL,
                      completed_at = CASE WHEN ? AND storage_id IS NOT NULL
                                       THEN NULL ELSE ? END,
                      seen_by = CASE WHEN ? AND storage_id IS NOT NULL
                                  THEN COALESCE(seen_by, ?) ELSE seen_by END,
                      updated_at = ?
                WHERE backup_id = ? AND ${notDeleted} AND ${notACopy}`,
              [
                full,
                filename,
                task.result.bytes,
                checksum,
                full,
                task.finishedAt ?? now,
                full,
                now + BUCKET_COPY_SEEN_WITHIN_MS,
                now,
                task.backupId,
                task.backupId,
              ]
            )
          } else {
            for (const outcome of outcomes) {
              const waits = full && outcome.status === "available"
              yield* transaction.execute(
                `UPDATE ${databaseTable("backup_artifact")}
                    SET status = CASE WHEN ? AND storage_id IS NOT NULL
                                   THEN 'running' ELSE ? END,
                        filename = ?,
                        bytes = CASE WHEN ? = 'available' THEN ? ELSE NULL END,
                        checksum_sha256 = CASE WHEN ? = 'available' THEN ? ELSE NULL END,
                        error = ?, error_code = ?,
                        completed_at = CASE WHEN ? AND storage_id IS NOT NULL
                                         THEN NULL ELSE ? END,
                        seen_by = CASE WHEN ? AND storage_id IS NOT NULL
                                    THEN COALESCE(seen_by, ?) ELSE seen_by END,
                        updated_at = ?
                  WHERE id = ? AND backup_id = ? AND ${notDeleted}
                    AND ${notACopy}`,
                [
                  waits,
                  outcome.status,
                  filename,
                  outcome.status,
                  task.result.bytes,
                  outcome.status,
                  checksum,
                  outcome.error,
                  outcome.errorCode ?? null,
                  waits,
                  task.finishedAt ?? now,
                  waits,
                  now + BUCKET_COPY_SEEN_WITHIN_MS,
                  now,
                  outcome.artifactId,
                  task.backupId,
                  task.backupId,
                ]
              )
            }
            // A copy the create was sent to make that its report leaves out
            // was never made: it fails, rather than stay queued for good.
            yield* transaction.execute(
              `UPDATE ${databaseTable("backup_artifact")}
                  SET status = 'failed', error = ?, completed_at = ?,
                      updated_at = ?
                WHERE backup_id = ? AND status IN ('queued', 'running')
                  AND seen_by IS NULL
                  AND id NOT IN (${outcomes.map(() => "?").join(", ")})
                  AND ${notACopy}`,
              [
                "Its Relay reported the backup made without this copy",
                task.finishedAt ?? now,
                now,
                task.backupId,
                ...outcomes.map((outcome) => outcome.artifactId),
                task.backupId,
              ]
            )
          }
          // A delete was asked for before the create finished: what it
          // uploaded never waits to be seen.
          if (full) {
            const [deleteAsked] = yield* transaction.queryRows<RowDataPacket>(
              `SELECT 1 AS found FROM ${databaseTable("backup_task")}
                WHERE backup_id = ? AND task_kind = 'delete' LIMIT 1`,
              [task.backupId]
            )
            if (deleteAsked) {
              yield* endWaitingCopies(transaction, {
                backupId: task.backupId,
                now,
              })
            }
          }
          const status = yield* backupStatusFromCopies(
            transaction,
            task.backupId
          )
          yield* transaction.execute(
            `UPDATE ${databaseTable("backup")}
                SET status = ?, filename = ?, bytes = ?,
                    checksum_sha256 = ?, restic_snapshot_id = ?,
                    recoverable = ?, warnings = ?,
                    completed_at = ?, updated_at = ?
              WHERE id = ?`,
            [
              deleting ? "deleting" : status,
              filename,
              task.result.bytes,
              checksum,
              snapshotId,
              archiveResult?.recoverable === true,
              JSON.stringify(task.result.warnings),
              status === "running" ? null : (task.finishedAt ?? now),
              now,
              task.backupId,
            ]
          )
          return
        }
        if (task.status === "failed" || task.status === "cancelled") {
          yield* transaction.execute(
            `UPDATE ${databaseTable("backup")}
                SET status = ?, completed_at = ?, updated_at = ?
              WHERE id = ?`,
            [
              deleting ? "deleting" : "failed",
              task.finishedAt ?? now,
              now,
              task.backupId,
            ]
          )
          yield* transaction.execute(
            `UPDATE ${databaseTable("backup_artifact")}
                SET status = 'failed', error = ?, error_code = ?,
                    completed_at = ?, updated_at = ?
              WHERE backup_id = ? AND status IN ('queued', 'running')
                AND ${notACopy}`,
            [
              task.error,
              task.errorCode ?? null,
              task.finishedAt ?? now,
              now,
              task.backupId,
              task.backupId,
            ]
          )
        }
      })
    ).pipe(
      // Its rows were rolled back with the transaction; nothing changed.
      Effect.catchTag("ReportedBackupRefused", () =>
        Effect.sync(() => {
          changed = false
        })
      )
    )
    return changed
  }
)

const backupCatalogColumns = `backup.id, backup.relay_id, backup.target_kind, backup.target_id,
            backup.artifact_kind, backup.backup_mode, backup.reason,
            backup.status, backup.name, backup.filename, backup.bytes,
            backup.checksum_sha256, backup.restic_snapshot_id, backup.warnings,
            backup.created_by, backup.storage_id, backup.object_key,
            backup.linked_from_backup_id, backup.linked_from_target_id,
            (SELECT legacy.legacy_id FROM ${databaseTable("instance_id")} legacy WHERE legacy.id = backup.linked_from_target_id) AS linked_from_legacy_id,
            backup.consistency, backup.batch_id,
            (SELECT schedule.name FROM ${databaseTable("schedule")} schedule WHERE schedule.id = backup.schedule_id) AS schedule_name,
            backup.completed_at AS completed_at_ms,
            backup.created_at AS created_at_ms,
            task.id AS task_id, task.task_kind AS task_kind,
            task.status AS task_status, task.bytes_completed AS task_bytes_completed,
            task.bytes_total AS task_bytes_total, task.phase AS task_phase,
            task.current_artifact_id AS task_current_artifact_id,
            task.current_path AS task_current_path, task.error AS task_error,
            task.error_code AS task_error_code,
            task.started_at AS task_started_at_ms,
            task.updated_at AS task_updated_at_ms`

const latestBackupTaskJoin = `JOIN ${databaseTable("backup_task")} task ON task.id = (
         SELECT latest.id
           FROM ${databaseTable("backup_task")} latest
          WHERE latest.backup_id = backup.id
          ORDER BY latest.created_at DESC, latest.id DESC
          LIMIT 1
       )`

const backupActiveSql = `(backup.status IN ('queued', 'running', 'deleting')
  OR (backup.status = 'available' AND task.status IN ('queued', 'running'))
  OR EXISTS (
    SELECT 1 FROM ${databaseTable("backup_artifact")} active_artifact
     WHERE active_artifact.backup_id = backup.id
       AND active_artifact.status IN ('queued', 'running', 'deleting')
  ))`

const backupFailedSql = `(backup.status = 'failed' OR EXISTS (
  SELECT 1 FROM ${databaseTable("backup_artifact")} failed_artifact
   WHERE failed_artifact.backup_id = backup.id
     AND failed_artifact.status = 'failed'
))`

const backupDisplayBytesSql = `(CASE
  WHEN backup.bytes IS NOT NULL THEN backup.bytes
  WHEN task.bytes_total IS NOT NULL
    AND (task.phase = 'uploading'
      OR (task.phase = 'finalizing' AND task.current_artifact_id IS NOT NULL))
    AND EXISTS (
      SELECT 1 FROM ${databaseTable("backup_artifact")} remote_artifact
       WHERE remote_artifact.backup_id = backup.id
         AND remote_artifact.storage_id IS NOT NULL
         AND remote_artifact.status <> 'deleted'
    )
    AND (task.current_artifact_id IS NOT NULL OR (
      SELECT COUNT(*) FROM ${databaseTable("backup_artifact")} remote_count
       WHERE remote_count.backup_id = backup.id
         AND remote_count.storage_id IS NOT NULL
         AND remote_count.status <> 'deleted'
    ) <= 1)
  THEN task.bytes_total
  ELSE NULL
END)`

const backupTargetSortSql = `(CASE backup.target_kind
  WHEN 'platform' THEN COALESCE(relay.name, '')
  WHEN 'instance' THEN COALESCE(instance.source_name, '')
  WHEN 'database' THEN COALESCE(managed_database.name, '')
  ELSE ''
END)`

function backupCatalogRecordFromRow(
  row: BackupRow,
  artifacts: Array<BackupArtifactRecord>
): BackupCatalogRecord {
  return {
    artifacts,
    artifactKind: row.artifact_kind,
    backupMode: row.backup_mode,
    batchId: row.batch_id,
    bytes: nullableDatabaseNumber(row.bytes, "backup bytes"),
    checksumSha256: row.checksum_sha256,
    completedAt: timestampIso(row.completed_at_ms, "backup completed at"),
    consistency: row.consistency,
    createdBy: row.created_by,
    createdAt: requiredTimestampIso(row.created_at_ms, "backup created at"),
    filename: row.filename,
    id: row.id,
    linkedFrom:
      row.linked_from_backup_id && row.linked_from_target_id
        ? {
            backupId: row.linked_from_backup_id,
            targetId: row.linked_from_target_id,
          }
        : null,
    name: row.name,
    objectKey: row.object_key,
    reason: row.reason,
    relayId: row.relay_id,
    resticSnapshotId: row.restic_snapshot_id,
    scheduleName: row.schedule_name,
    status: row.status,
    storageId: row.storage_id,
    targetId: row.target_id,
    targetKind: row.target_kind,
    taskBytesCompleted: safeDatabaseNumber(
      row.task_bytes_completed,
      "backup task progress"
    ),
    taskBytesTotal: nullableDatabaseNumber(
      row.task_bytes_total,
      "backup task total"
    ),
    taskCurrentArtifactId: row.task_current_artifact_id,
    taskCurrentPath: row.task_current_path,
    taskError: row.task_error,
    taskErrorCode: row.task_error_code,
    taskId: row.task_id,
    taskKind: row.task_kind,
    taskPhase: row.task_phase,
    taskStartedAt: timestampIso(
      row.task_started_at_ms,
      "backup task started at"
    ),
    taskStatus: row.task_status,
    taskUpdatedAt: requiredTimestampIso(
      row.task_updated_at_ms,
      "backup task updated at"
    ),
    warnings: parseWarnings(row.warnings),
  }
}

// The catalog records of the backups `where` names, with their artifacts.
const catalogRecordsWhere = Effect.fnUntraced(function* (
  where: string,
  values: ReadonlyArray<string>,
  limit: number,
  taskJoin = latestBackupTaskJoin
) {
  const database = yield* Database
  const rows = yield* database.queryRows<BackupRow>(
    "backup_catalog_where",
    `SELECT ${backupCatalogColumns}
       FROM ${databaseTable("backup")} backup
       ${taskJoin}
      WHERE backup.status <> 'deleted' AND ${where}
      ORDER BY backup.created_at DESC, backup.id DESC
      LIMIT ${Math.max(1, Math.floor(limit))}`,
    [...values]
  )
  if (rows.length === 0) return []
  const artifacts = yield* database.queryRows<BackupCatalogArtifactRow>(
    "backup_artifact_catalog_where",
    `SELECT id, backup_id, storage_id, status, filename, object_key,
            bytes, checksum_sha256, error, error_code,
            ${checkingSql(databaseTable("backup_artifact"))}
       FROM ${databaseTable("backup_artifact")}
      WHERE backup_id IN (${rows.map(() => "?").join(", ")})
        AND status <> 'deleted'
      ORDER BY created_at ASC, id ASC`,
    rows.map((row) => row.id)
  )
  const byBackup = new Map<string, Array<BackupArtifactRecord>>()
  for (const artifact of artifacts) {
    byBackup.set(artifact.backup_id, [
      ...(byBackup.get(artifact.backup_id) ?? []),
      backupArtifactFromRow(artifact),
    ])
  }
  return rows.map((row) =>
    backupCatalogRecordFromRow(row, byBackup.get(row.id) ?? [])
  )
})

/**
 * The newest backup of each of a Relay's targets, the newest of each that
 * finished and can be restored (`available`), and every backup of the
 * newest batch among them, as an App's page shows its volumes.
 */
export const listTargetBackupsEffect = Effect.fn("backups.targets")(function* (
  relayId: string,
  targets: ReadonlyArray<{ id: string; kind: BackupTargetKind }>
) {
  if (targets.length === 0) {
    return { available: [], batch: [], latest: [], restores: [] }
  }
  const where = `backup.relay_id = ? AND (${targets
    .map(() => "(backup.target_kind = ? AND backup.target_id = ?)")
    .join(" OR ")})`
  const values = [
    relayId,
    ...targets.flatMap((target) => [target.kind, target.id]),
  ]
  const recent = yield* catalogRecordsWhere(where, values, 500)
  const latest = new Map<string, BackupCatalogRecord>()
  const available = new Map<string, BackupCatalogRecord>()
  for (const record of recent) {
    const key = `${record.targetKind}:${record.targetId}`
    if (!latest.has(key)) latest.set(key, record)
    if (record.status === "available" && !available.has(key)) {
      available.set(key, record)
    }
  }
  const batchId = recent.find((record) => record.batchId !== null)?.batchId
  const batch = batchId
    ? yield* catalogRecordsWhere(
        "backup.relay_id = ? AND backup.batch_id = ?",
        [relayId, batchId],
        100
      )
    : []
  // Each target's newest restore, even on a backup something else ran on
  // since, so its outcome stays shown; whichever backup it restored, the
  // target's own or another resource's, and one backup restored into two
  // targets shows on each.
  const database = yield* Database
  const newest = new Map<string, string>()
  for (const row of yield* database.queryRows<
    RowDataPacket & { id: string; target: string }
  >(
    "backup_target_restores",
    `SELECT task.id,
            CONCAT(COALESCE(task.target_kind, backup.target_kind), ':',
                   COALESCE(task.target_id, backup.target_id)) AS target
       FROM ${databaseTable("backup_task")} task
       JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
      WHERE backup.relay_id = ? AND backup.status <> 'deleted'
        AND task.task_kind = 'restore'
        AND (${targets
          .map(
            () =>
              "(COALESCE(task.target_kind, backup.target_kind) = ? AND COALESCE(task.target_id, backup.target_id) = ?)"
          )
          .join(" OR ")})
      ORDER BY task.created_at DESC, task.id DESC
      LIMIT 500`,
    [relayId, ...targets.flatMap((target) => [target.kind, target.id])]
  )) {
    if (!newest.has(row.target)) newest.set(row.target, row.id)
  }
  const taskTargets = new Map(
    [...newest].map(([target, taskId]) => [taskId, target])
  )
  const restores = new Map<string, BackupCatalogRecord>()
  if (taskTargets.size > 0) {
    const ids = [...taskTargets.keys()]
    for (const record of yield* catalogRecordsWhere(
      "backup.relay_id = ?",
      [...ids, relayId],
      ids.length,
      `JOIN ${databaseTable("backup_task")} task
         ON task.backup_id = backup.id
        AND task.id IN (${ids.map(() => "?").join(", ")})`
    )) {
      const key = taskTargets.get(record.taskId)
      if (!key) continue
      // Shown as the target's, which it went into.
      const [kind, ...id] = key.split(":")
      restores.set(key, {
        ...record,
        targetId: id.join(":"),
        targetKind: kind as BackupTargetKind,
      })
    }
  }
  return {
    available: [...available.values()],
    batch,
    latest: [...latest.values()],
    restores: [...restores.values()],
  }
})

/** The backup a backup task belongs to, by the task's ID. */
export const getBackupForTaskEffect = Effect.fn("backups.forTask")(function* (
  taskId: string
) {
  const [record] = yield* catalogRecordsWhere(
    `backup.id = (SELECT task_lookup.backup_id
       FROM ${databaseTable("backup_task")} task_lookup
      WHERE task_lookup.id = ?)`,
    [taskId],
    1
  )
  return record ?? null
})

/**
 * A restore task's backup and the resource it went into: the backup's own,
 * or the one the task names.
 */
export const getRestoreForTaskEffect = Effect.fn("backups.restoreForTask")(
  function* (taskId: string) {
    const backup = yield* getBackupForTaskEffect(taskId)
    if (!backup) return null
    const database = yield* Database
    const [task] = yield* database.queryRows<
      RowDataPacket & {
        target_id: string | null
        target_kind: BackupTargetKind | null
      }
    >(
      "backup_restore_target",
      `SELECT target_kind, target_id
         FROM ${databaseTable("backup_task")}
        WHERE id = ?`,
      [taskId]
    )
    const target: BackupTarget =
      task?.target_kind && task.target_id
        ? { id: task.target_id, kind: task.target_kind }
        : { id: backup.targetId, kind: backup.targetKind }
    return { backup, target }
  }
)

export const getBackupCatalogRecordEffect = Effect.fn("backups.get")(function* (
  backupId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<BackupRow>(
    "backup_catalog_get",
    `SELECT ${backupCatalogColumns}
       FROM ${databaseTable("backup")} backup
       ${latestBackupTaskJoin}
      WHERE backup.id = ? AND backup.status <> 'deleted'
      LIMIT 1`,
    [backupId]
  )
  const row = rows[0]
  if (!row) return null
  const artifacts = yield* database.queryRows<BackupCatalogArtifactRow>(
    "backup_artifact_catalog_get",
    `SELECT id, backup_id, storage_id, status, filename, object_key,
            bytes, checksum_sha256, error, error_code,
            ${checkingSql(databaseTable("backup_artifact"))}
       FROM ${databaseTable("backup_artifact")}
      WHERE backup_id = ? AND status <> 'deleted'
      ORDER BY created_at ASC, id ASC`,
    [backupId]
  )
  return backupCatalogRecordFromRow(row, artifacts.map(backupArtifactFromRow))
})

export const listBackupCatalogPageEffect = Effect.fn("backups.page")(function* (
  input: BackupCatalogPageInput
) {
  const database = yield* Database
  const clauses = ["backup.status <> 'deleted'"]
  const values: Array<boolean | null | number | string> = []

  if (!input.isAdmin) {
    if (input.allowedScopes.length === 0 && input.appScopes.length === 0) {
      return { hasMore: false, items: [] as Array<BackupCatalogPageRecord> }
    }
    const visible = visibleBackupsSql(input)
    clauses.push(visible.sql)
    values.push(...visible.values)
  }

  if (input.backupId) {
    clauses.push("backup.id = ?")
    values.push(input.backupId)
  }
  if (input.app) {
    const used = input.app.volumeIds
    clauses.push(`backup.relay_id = ? AND (
        (backup.target_kind = 'app' AND backup.target_id = ?)
        OR (backup.target_kind = 'volume' AND (backup.target_id LIKE ?${
          used.length > 0
            ? ` OR backup.target_id IN (${used.map(() => "?").join(", ")})`
            : ""
        })))`)
    values.push(
      input.app.relayId,
      input.app.appId,
      `${input.app.appId}/%`,
      ...used
    )
  }
  if (input.scope) {
    clauses.push("backup.target_kind = ?")
    values.push(input.scope.kind)
    if ("relayId" in input.scope) {
      clauses.push("backup.relay_id = ?")
      values.push(input.scope.relayId)
      if (input.scope.kind !== "platform") {
        clauses.push("backup.target_id = ?")
        values.push(input.scope.targetId)
      }
    }
  }
  if (input.search) {
    const pattern = `%${escapeBackupSearch(input.search)}%`
    clauses.push(`(
        LOWER(backup.name) LIKE ? ESCAPE '\\\\'
        OR LOWER(CAST(backup.id AS CHAR)) LIKE ? ESCAPE '\\\\'
        OR LOWER(CAST(backup.target_id AS CHAR)) LIKE ? ESCAPE '\\\\'
        OR LOWER(CAST(backup.relay_id AS CHAR)) LIKE ? ESCAPE '\\\\'
        OR LOWER(COALESCE(relay.name, '')) LIKE ? ESCAPE '\\\\'
        OR LOWER(COALESCE(instance.source_name, '')) LIKE ? ESCAPE '\\\\'
        OR LOWER(COALESCE(managed_database.name, '')) LIKE ? ESCAPE '\\\\'
        ${input.isAdmin ? `OR EXISTS (
          SELECT 1 FROM ${databaseTable("tag_member")} tm
          JOIN ${databaseTable("tag")} t ON tm.tag_id = t.id
          WHERE tm.subject_id = backup.id AND LOWER(t.name) LIKE ? ESCAPE '\\\\'
        )` : ""}
      )`)
    values.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern)
    if (input.isAdmin) values.push(pattern)
  }
  if (input.status === "active") clauses.push(backupActiveSql)
  if (input.status === "failed") {
    clauses.push(`NOT ${backupActiveSql}`, backupFailedSql)
  }
  if (input.status === "available") {
    clauses.push(
      `NOT ${backupActiveSql}`,
      `NOT ${backupFailedSql}`,
      "backup.status = 'available'"
    )
  }

  const order = backupCatalogOrder(input.sort)
  if (input.cursor) {
    clauses.push(
      backupCatalogCursorClause(order.sql, input.direction, input.cursor.value)
    )
    if (input.cursor.value === null) {
      values.push(input.cursor.id)
    } else if (input.sort === "size") {
      values.push(input.cursor.value, input.cursor.value, input.cursor.id)
    } else {
      values.push(input.cursor.value, input.cursor.value, input.cursor.id)
    }
  }

  const direction = input.direction === "asc" ? "ASC" : "DESC"
  const nullOrder = input.sort === "size" ? `${order.sql} IS NULL ASC, ` : ""
  values.push(input.limit + 1)
  const rows = yield* database.queryRows<BackupCatalogPageRow>(
    "backup_catalog_page",
    `SELECT ${backupCatalogColumns},
              relay.id IS NOT NULL AS relay_present,
              ${order.selectSql} AS order_value
         FROM ${databaseTable("backup")} backup
         ${latestBackupTaskJoin}
         LEFT JOIN ${databaseTable("relay")} relay
           ON relay.id = backup.relay_id
         LEFT JOIN ${databaseTable("instance")} instance
           ON backup.target_kind = 'instance'
          AND instance.relay_id = backup.relay_id
          AND instance.instance_id = backup.target_id
         LEFT JOIN ${databaseTable("database")} managed_database
           ON backup.target_kind = 'database'
          AND managed_database.relay_id = backup.relay_id
          AND managed_database.database_id = backup.target_id
        WHERE ${clauses.map((clause) => `(${clause})`).join(" AND ")}
        ORDER BY ${nullOrder}${order.sql} ${direction}, backup.id ${direction}
        LIMIT ?`,
    values
  )
  const pageRows = rows.slice(0, input.limit)
  const backupIds = pageRows.map((row) => row.id)
  const tagsByBackup = new Map<string, string[]>()
  const artifactsByBackup = new Map<string, Array<BackupArtifactRecord>>()
  if (backupIds.length > 0) {
    const placeholders = backupIds.map(() => "?").join(", ")
    if (input.isAdmin) {
      const tags = yield* database.queryRows<
        RowDataPacket & { tag_id: string; subject_id: string }
      >(
        "backup_page_tags",
        `SELECT tag_id,subject_id FROM ${databaseTable("tag_member")} WHERE subject_id IN (${placeholders})`,
        backupIds
      )
      for (const { subject_id, tag_id } of tags) {
        const ids = tagsByBackup.get(subject_id) ?? []
        ids.push(tag_id)
        tagsByBackup.set(subject_id, ids)
      }
    }
    const artifactRows = yield* database.queryRows<BackupCatalogArtifactRow>(
      "backup_artifact_catalog_page",
      `SELECT id, backup_id, storage_id, status, filename, object_key,
                bytes, checksum_sha256, error, error_code,
                ${checkingSql(databaseTable("backup_artifact"))}
           FROM ${databaseTable("backup_artifact")}
          WHERE backup_id IN (${placeholders}) AND status <> 'deleted'
          ORDER BY created_at ASC, id ASC`,
      backupIds
    )
    for (const artifactRow of artifactRows) {
      const artifacts = artifactsByBackup.get(artifactRow.backup_id) ?? []
      artifacts.push(backupArtifactFromRow(artifactRow))
      artifactsByBackup.set(artifactRow.backup_id, artifacts)
    }
  }
  return {
    hasMore: rows.length > input.limit,
    items: pageRows.map((row) => ({
      tagIds: tagsByBackup.get(row.id) ?? [],
      orderValue: backupOrderValue(row.order_value, input.sort),
      record: backupCatalogRecordFromRow(
        row,
        artifactsByBackup.get(row.id) ?? []
      ),
      relayPresent: Boolean(row.relay_present),
    })),
  }
})

function backupArtifactFromRow(
  row: BackupCatalogArtifactRow
): BackupArtifactRecord {
  return {
    bytes: nullableDatabaseNumber(row.bytes, "backup artifact bytes"),
    checking: Boolean(Number(row.checking)),
    checksumSha256: row.checksum_sha256,
    error: row.error,
    errorCode: row.error_code ?? null,
    filename: row.filename,
    id: row.id,
    objectKey: row.object_key,
    status: row.status,
    storageId: row.storage_id,
  }
}

function escapeBackupSearch(value: string): string {
  return value.replace(/[\\%_]/gu, (character) => `\\${character}`)
}

function backupCatalogOrder(sort: BackupCatalogPageInput["sort"]): {
  selectSql: string
  sql: string
} {
  if (sort === "name") {
    const sql = "LOWER(backup.name) COLLATE utf8mb4_bin"
    return { selectSql: sql, sql }
  }
  if (sort === "target") {
    const sql = `LOWER(${backupTargetSortSql}) COLLATE utf8mb4_bin`
    return { selectSql: sql, sql }
  }
  if (sort === "size") {
    return { selectSql: backupDisplayBytesSql, sql: backupDisplayBytesSql }
  }
  // backup.created_at stores epoch milliseconds, so the raw column is both the
  // cursor value and the seek predicate, keeping the (created_at, id) index.
  return { selectSql: "backup.created_at", sql: "backup.created_at" }
}

function backupCatalogCursorClause(
  orderSql: string,
  direction: BackupCatalogPageInput["direction"],
  cursorValue: number | string | null
): string {
  const operator = direction === "asc" ? ">" : "<"
  if (cursorValue === null) {
    return `${orderSql} IS NULL AND backup.id ${operator} ?`
  }
  return `(${orderSql} ${operator} ?
    OR (${orderSql} = ? AND backup.id ${operator} ?)
    ${orderSql === backupDisplayBytesSql ? `OR ${orderSql} IS NULL` : ""})`
}

function backupOrderValue(
  value: number | string | null,
  sort: BackupCatalogPageInput["sort"]
): number | string | null {
  if (value === null || sort === "name" || sort === "target") return value
  return safeDatabaseNumber(value, "backup order value")
}

export const listDispatchableBackupTasksEffect = Effect.fn(
  "backups.dispatchable"
)(function* (relayId: string) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  // It reads tasks others are adding, and MySQL may end it for a deadlock,
  // which would end the Relay's whole pass.
  yield* database
    .execute(
      "backup_dependency_failures",
      `UPDATE ${databaseTable("backup_task")} dependent
         JOIN ${databaseTable("backup_task")} dependency
           ON dependency.id = dependent.depends_on_task_id
          SET dependent.status = 'failed',
              dependent.error = 'The pre-restore safety backup did not complete',
              dependent.finished_at = ?,
              dependent.updated_at = ?
        WHERE dependent.status = 'queued'
          AND dependent.task_kind = 'restore'
          AND dependency.status IN ('failed', 'cancelled')`,
      [now, now]
    )
    .pipe(Effect.retry({ times: 1, while: isDeadlock }))
  const rows = yield* database.queryRows<DispatchableBackupRow>(
    "backup_dispatchable_list",
    `SELECT backup.id AS backup_id, backup.target_kind, backup.target_id,
            backup.artifact_kind, backup.backup_mode, backup.reason,
            backup.bytes, backup.checksum_sha256, backup.restic_snapshot_id,
            backup.repository_id,
            (
              SELECT create_task.id
                FROM ${databaseTable("backup_task")} create_task
               WHERE create_task.backup_id = backup.id
                 AND create_task.task_kind = 'create'
               ORDER BY create_task.created_at ASC, create_task.id ASC
               LIMIT 1
            ) AS create_task_id,
            task.id AS task_id, task.task_kind, task.reserved_bytes,
            task.export_format,
            task.created_at AS task_created_at_ms,
            task.target_kind AS task_target_kind,
            task.target_id AS task_target_id,
            backup.storage_id, backup.object_key,
            backup.linked_from_backup_id, backup.linked_from_target_id,
            (SELECT legacy.legacy_id FROM ${databaseTable("instance_id")} legacy WHERE legacy.id = backup.linked_from_target_id) AS linked_from_legacy_id,
            backup.consistency, backup.batch_id,
            (
              SELECT COUNT(*)
                FROM ${databaseTable("backup")} batch_member
               WHERE backup.batch_id IS NOT NULL
                 AND batch_member.relay_id = backup.relay_id
                 AND batch_member.batch_id = backup.batch_id
                 AND batch_member.consistency = 'stopped'
            ) AS batch_size,
            COALESCE(policy.exclude_patterns, JSON_ARRAY()) AS exclude_patterns
       FROM ${databaseTable("backup")} backup
       JOIN ${databaseTable("backup_task")} task
         ON task.backup_id = backup.id
        AND task.task_kind IN ('create', 'restore', 'delete', 'export')
       LEFT JOIN ${databaseTable("backup_policy")} policy
         ON policy.relay_id = backup.relay_id
        AND policy.target_kind = backup.target_kind
        AND policy.target_id = backup.target_id
      WHERE backup.relay_id = ?
        AND (
          (backup.backup_mode = 'full'
            AND ((backup.target_kind = 'instance' AND backup.artifact_kind = 'archive')
              OR (backup.target_kind = 'database' AND backup.artifact_kind = 'database_dump')
              OR (backup.target_kind = 'platform' AND backup.artifact_kind = 'platform_bundle')
              OR (backup.target_kind IN ('app', 'volume') AND backup.artifact_kind = 'tar_archive')))
          OR (backup.backup_mode = 'incremental'
            AND backup.artifact_kind = 'restic_snapshot')
        )
        AND ((task.task_kind = 'create' AND backup.status = 'queued')
          OR (task.task_kind = 'restore' AND backup.status = 'available')
          OR (task.task_kind = 'delete' AND backup.status = 'deleting')
          OR (task.task_kind = 'export' AND backup.status = 'available'))
        AND task.status = 'queued'
        -- A restore follows its safety backup only once it succeeded; a
        -- delete follows the create it waits on however that ended.
        AND (task.depends_on_task_id IS NULL OR EXISTS (
          SELECT 1
            FROM ${databaseTable("backup_task")} dependency
           WHERE dependency.id = task.depends_on_task_id
             AND (dependency.status = 'succeeded'
               OR (task.task_kind = 'delete'
                 AND dependency.status IN ('failed', 'cancelled')))
        ))
      ORDER BY task.created_at ASC, task.id ASC`,
    [relayId]
  )
  const artifactRows = yield* database.queryRows<BackupArtifactRow>(
    "backup_dispatchable_artifacts",
    `SELECT artifact.id, artifact.backup_id, artifact.storage_id,
            artifact.status, artifact.filename, artifact.object_key,
            artifact.bytes, artifact.checksum_sha256, artifact.error,
            artifact.error_code
       FROM ${databaseTable("backup_artifact")} artifact
       JOIN ${databaseTable("backup")} backup ON backup.id = artifact.backup_id
      WHERE backup.relay_id = ? AND artifact.status <> 'deleted'
      ORDER BY ${backupCopyOrderSql}`,
    [relayId]
  )
  const artifactsByBackup = new Map<string, Array<BackupArtifactRow>>()
  for (const artifact of artifactRows) {
    const artifacts = artifactsByBackup.get(artifact.backup_id) ?? []
    artifacts.push(artifact)
    artifactsByBackup.set(artifact.backup_id, artifacts)
  }
  return rows.map((row): BackupDispatch | UndispatchableBackupTask => {
    const artifacts = artifactsByBackup.get(row.backup_id) ?? []
    const undispatchable = (reason: string) => ({
      backupId: row.backup_id,
      kind: "undispatchable" as const,
      reason,
      taskId: row.task_id,
    })
    const archive = linkedArchive(row)
    if (row.task_kind === "restore") {
      const artifact = artifacts.find(
        (candidate) => candidate.status === "available"
      )
      const destination =
        row.task_target_kind && row.task_target_id
          ? { id: row.task_target_id, kind: row.task_target_kind }
          : { id: row.target_id, kind: row.target_kind }
      const restoreIdentity = restoreArchive(row, row.backup_id, destination)
      if (row.backup_mode === "incremental") {
        if (!artifact || !row.restic_snapshot_id) {
          return undispatchable("The snapshot is missing restore metadata")
        }
        return {
          ...restoreIdentity,
          artifactId: artifact.id,
          backupId: row.backup_id,
          kind: "restore",
          objectKey: null,
          snapshotId: row.restic_snapshot_id,
          storageId: null,
          target: destination,
          taskId: row.task_id,
        }
      }
      const bytes = nullableDatabaseNumber(
        artifact?.bytes ?? null,
        "backup artifact bytes"
      )
      if (!artifact || bytes === null || !artifact.checksum_sha256) {
        return undispatchable(
          "The backup is missing restore integrity metadata"
        )
      }
      return {
        ...restoreIdentity,
        backupId: row.backup_id,
        bytes,
        checksumSha256: artifact.checksum_sha256,
        artifactId: artifact.id,
        kind: "restore",
        objectKey: artifact.object_key,
        storageId: artifact.storage_id,
        target: destination,
        taskId: row.task_id,
      }
    }
    if (row.task_kind === "export") {
      if (!row.restic_snapshot_id) {
        return undispatchable("The snapshot is missing export metadata")
      }
      return {
        backupId: row.backup_id,
        format: storedExportFormat(row.export_format),
        kind: "export",
        snapshotId: row.restic_snapshot_id,
        target: { id: row.target_id, kind: row.target_kind },
        taskId: row.task_id,
        ttlMs: clampBackupExportTtlMs(
          // Export tasks store the requested TTL (ms) in reserved_bytes.
          nullableDatabaseNumber(row.reserved_bytes, "export ttl") ??
            BACKUP_EXPORT_TTL_MIN_MS
        ),
      }
    }
    if (row.task_kind === "delete") {
      return {
        ...archive,
        artifacts: artifacts.map(dispatchArtifact),
        backupId: row.backup_id,
        kind: "delete",
        ...(row.restic_snapshot_id
          ? { snapshotId: row.restic_snapshot_id }
          : row.backup_mode === "incremental" && row.create_task_id
            ? { createTaskId: row.create_task_id }
            : {}),
        target: { id: row.target_id, kind: row.target_kind },
        taskId: row.task_id,
      }
    }
    const batch = stoppedBatch(
      row.consistency ?? undefined,
      row.batch_id ?? undefined,
      Number(row.batch_size)
    )
    return {
      artifacts: artifacts.map(dispatchArtifact),
      artifactKind: row.artifact_kind,
      backupId: row.backup_id,
      // A database is stopped only as one of a stopped batch: left alone in
      // it, as when the rest are gone, it is dumped as it runs.
      ...(row.consistency &&
      (row.target_kind !== "database" || "batch" in batch)
        ? { consistency: row.consistency }
        : {}),
      ...batch,
      exclude: parseExcludes(row.exclude_patterns),
      kind: "create",
      maxBytes: nullableDatabaseNumber(
        row.reserved_bytes,
        "backup reservation"
      ),
      mode: row.backup_mode,
      reason: row.reason,
      target: { id: row.target_id, kind: row.target_kind },
      taskId: row.task_id,
    }
  })
})

// A stopped batch's backups share one stopped window on the Relay, so an
// App's volumes are copied from the same quiet moment.
function stoppedBatch(
  consistency: BackupConsistency | undefined,
  batchId: string | undefined,
  size: number | undefined
) {
  return consistency === "stopped" && batchId && size !== undefined && size >= 2
    ? { batch: { id: batchId, size } }
    : {}
}

// The archive identity a linked backup's tasks name, so the Relay finds and
// checks the archive it shares with the backup it was made as.
function linkedArchive(row: {
  linked_from_backup_id: string | null
  linked_from_legacy_id?: string | null
  linked_from_target_id: string | null
}) {
  return row.linked_from_backup_id && row.linked_from_target_id
    ? {
        archive: {
          backupId: row.linked_from_backup_id,
          // An archive made before 12-character instance IDs names its
          // server by the old ID, which another Relay can't translate.
          ...(row.linked_from_legacy_id
            ? { legacyTargetId: row.linked_from_legacy_id }
            : {}),
          targetId: row.linked_from_target_id,
        },
      }
    : {}
}

// The archive identity a restore's Relay task checks its backup against:
// what a linked backup was made as, or, restoring into another resource,
// the backup and resource it was taken of.
function restoreArchive(
  row: {
    linked_from_backup_id: string | null
    linked_from_legacy_id?: string | null
    linked_from_target_id: string | null
    target_id: string
  },
  backupId: string,
  destination: { id: string }
) {
  const linked = linkedArchive(row)
  if (linked.archive) return linked
  return destination.id === row.target_id
    ? {}
    : { archive: { backupId, targetId: row.target_id } }
}

export const reserveBackupRestoreEffect = Effect.fn("backups.reserveRestore")(
  function* (input: {
    backupId: string
    dependsOnTaskId: string | null
    requestedBy: string
    /**
     * Where the backup goes: its own resource when omitted, or another of
     * the same kind on its Relay, as when its own is gone.
     */
    target?: BackupTarget
    taskId: string
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const reserve = database.transaction(
      "backup_reserve_restore",
      (transaction) =>
        Effect.gen(function* () {
          const rows = yield* transaction.queryRows<BackupRow>(
            `SELECT backup.id, backup.relay_id, backup.target_kind,
                    backup.target_id, backup.storage_id, backup.object_key,
                    backup.bytes, backup.checksum_sha256, backup.backup_mode,
                    backup.artifact_kind, backup.restic_snapshot_id,
                    backup.repository_id, backup.linked_from_backup_id,
                    backup.linked_from_target_id,
                    (SELECT legacy.legacy_id FROM ${databaseTable("instance_id")} legacy WHERE legacy.id = backup.linked_from_target_id) AS linked_from_legacy_id
               FROM ${databaseTable("backup")} backup
              WHERE backup.id = ? AND backup.status = 'available'
                AND (
                  (backup.backup_mode = 'full'
                    AND ((backup.target_kind = 'instance' AND backup.artifact_kind = 'archive')
                      OR (backup.target_kind = 'database' AND backup.artifact_kind = 'database_dump')
                      OR (backup.target_kind IN ('app', 'volume') AND backup.artifact_kind = 'tar_archive')))
                  OR (backup.backup_mode = 'incremental'
                    AND backup.artifact_kind = 'restic_snapshot'
                    AND backup.restic_snapshot_id IS NOT NULL)
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM ${databaseTable("backup_task")} active_task
                   WHERE active_task.backup_id = backup.id
                     AND active_task.task_kind IN ('restore', 'delete')
                     AND active_task.status IN ('queued', 'running')
                )
              FOR UPDATE`,
            [input.backupId]
          )
          const backup = rows[0]
          const artifacts = backup
            ? yield* transaction.queryRows<BackupArtifactRow>(
                `SELECT artifact.id, artifact.backup_id, artifact.storage_id,
                        artifact.status, artifact.filename, artifact.object_key,
                        artifact.bytes, artifact.checksum_sha256, artifact.error,
            artifact.error_code
                   FROM ${databaseTable("backup_artifact")} artifact
                  WHERE artifact.backup_id = ? AND artifact.status = 'available'
                  ORDER BY ${backupCopyOrderSql}
                  FOR UPDATE`,
                [input.backupId]
              )
            : []
          const artifact = artifacts[0]
          const resticRestore =
            backup?.backup_mode === "incremental" &&
            Boolean(backup.restic_snapshot_id)
          const bytes = nullableDatabaseNumber(
            artifact?.bytes ?? null,
            "backup artifact bytes"
          )
          if (
            !backup ||
            !artifact ||
            (!resticRestore && (bytes === null || !artifact.checksum_sha256))
          ) {
            return yield* BackupStorageError.make({
              code: "backup_unavailable",
              operation: "backup.restore",
              reason: "Only complete backups can be restored",
            })
          }
          const destination = input.target ?? {
            id: backup.target_id,
            kind: backup.target_kind,
          }
          if (destination.kind !== backup.target_kind) {
            return yield* BackupStorageError.make({
              code: "restore_target_mismatch",
              operation: "backup.restore",
              reason:
                "A backup can only be restored into the same kind of resource",
            })
          }
          // Restores into one resource queue behind each other, whichever
          // backup each restores, on its policy row, made first if it has
          // none yet so two can't both find nothing to wait for; the check
          // after it is a locking read, so it sees what the one before it
          // committed rather than this transaction's older snapshot. Ones
          // from before restores could go elsewhere went into their
          // backup's own resource.
          yield* lockBackupPolicy(
            transaction,
            {
              exclude: [],
              relayId: backup.relay_id,
              targetId: destination.id,
              targetKind: destination.kind,
            },
            now
          )
          const conflictingTasks =
            yield* transaction.queryRows<KnownBackupTaskRow>(
              `SELECT task.id
                 FROM ${databaseTable("backup_task")} task
                 JOIN ${databaseTable("backup")} active_backup
                   ON active_backup.id = task.backup_id
                WHERE active_backup.relay_id = ?
                  AND COALESCE(task.target_kind, active_backup.target_kind) = ?
                  AND COALESCE(task.target_id, active_backup.target_id) = ?
                  AND task.task_kind = 'restore'
                  AND task.status IN ('queued', 'running')
                LIMIT 1
                LOCK IN SHARE MODE`,
              [backup.relay_id, destination.kind, destination.id]
            )
          if (conflictingTasks[0]) {
            return yield* BackupStorageError.make({
              code: "restore_in_progress",
              operation: "backup.restore",
              reason: "Another restore is already in progress",
            })
          }
          yield* refuseIfFinalDeletionInProgress(transaction, {
            operation: "backup.restore",
            relayId: backup.relay_id,
            targetId: destination.id,
            targetKind: destination.kind,
          })
          const elsewhere = destination.id !== backup.target_id
          if (input.dependsOnTaskId) {
            const dependencies =
              yield* transaction.queryRows<KnownBackupTaskRow>(
                `SELECT id
                 FROM ${databaseTable("backup_task")}
                WHERE id = ? AND task_kind = 'create'
                LIMIT 1`,
                [input.dependsOnTaskId]
              )
            if (!dependencies[0]) {
              return yield* BackupStorageError.make({
                code: "invalid_restore_dependency",
                operation: "backup.restore",
                reason: "The pre-restore safety backup was not reserved",
              })
            }
          }
          yield* transaction.execute(
            `INSERT INTO ${databaseTable("backup_task")}
              (id, backup_id, task_kind, status, depends_on_task_id, requested_by,
               target_kind, target_id, created_at, updated_at)
             VALUES (?, ?, 'restore', 'queued', ?, ?, ?, ?, ?, ?)`,
            [
              input.taskId,
              input.backupId,
              input.dependsOnTaskId,
              input.requestedBy,
              elsewhere ? destination.kind : null,
              elsewhere ? destination.id : null,
              now,
              now,
            ]
          )
          return {
            ...restoreArchive(backup, input.backupId, destination),
            artifactId: artifact.id,
            backupId: input.backupId,
            ...(resticRestore
              ? { snapshotId: backup.restic_snapshot_id ?? undefined }
              : {
                  bytes: bytes ?? undefined,
                  checksumSha256: artifact.checksum_sha256 ?? undefined,
                }),
            kind: "restore",
            objectKey: resticRestore ? null : artifact.object_key,
            storageId: resticRestore ? null : artifact.storage_id,
            target: destination,
            taskId: input.taskId,
          } satisfies BackupRestoreDispatch
        })
    )
    return yield* reserve.pipe(retryDeadlocks)
  }
)

/**
 * What deleting a backup does next: send its delete to the Relay, nothing
 * at all when only the catalog record held it, or wait for the create still
 * making it to end first.
 */
export type BackupDeleteReservation =
  | { kind: "dispatch"; dispatch: BackupDeleteDispatch }
  | { kind: "removed" }
  | { kind: "waiting"; createTaskId: string }

const removeBackupTags = (tx: DatabaseTransaction, id: string) =>
  tx.execute(`DELETE FROM ${databaseTable("tag_member")} WHERE subject_id=?`, [id])

interface DeletableBackupRow extends BackupRow {
  repository_present: number | boolean
}

interface BackupTaskStateRow extends RowDataPacket {
  depends_on_task_id: string | null
  dependency_status: BackupTaskStatus | null
  id: string
  status: BackupTaskStatus
  task_kind: BackupRow["task_kind"]
}

/**
 * Reserves deleting a backup, whatever state it's in:
 *
 * - one already being deleted keeps its delete task, sent again, since a
 *   Relay takes a task ID once;
 * - one still being created is marked deleting at once, and its delete
 *   waits for the create to end, cancelled or not, so it never runs before
 *   the create writes what it deletes;
 * - an incremental one whose repository Hearth no longer has, as a deleted
 *   game server's left by older releases, can't be read or forgotten by
 *   anyone, so only its record goes.
 *
 * Refuse while the backup is restored or copied from, or its resource is
 * being deleted. Retention checks the policy again after waiting.
 */
export const reserveBackupDeleteEffect = Effect.fn("backups.reserveDelete")(
  function* (input: {
    backupId: string
    taskId: string
    requestedBy: string | null
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("backup_reserve_delete", (transaction) =>
      Effect.gen(function* () {
        // Deletes of backups sharing an archive queue on the backup it was
        // made as, so each sees whether the others still hold it. Every read
        // before the sharing check below locks, so that check reads after
        // this wait rather than from an earlier snapshot.
        const [linked] = yield* transaction.queryRows<
          RowDataPacket & { linked_from_backup_id: string | null }
        >(
          `SELECT linked_from_backup_id
             FROM ${databaseTable("backup")}
            WHERE id = ?
            FOR UPDATE`,
          [input.backupId]
        )
        if (linked?.linked_from_backup_id) {
          const [original] = yield* transaction.queryRows<RowDataPacket>(
            `SELECT id FROM ${databaseTable("backup")} WHERE id = ? FOR UPDATE`,
            [linked.linked_from_backup_id]
          )
          // Forgotten, as with its Relay: the first record still linked to
          // the archive stands in for it.
          if (!original) {
            yield* transaction.queryRows<RowDataPacket>(
              `SELECT id FROM ${databaseTable("backup")}
                WHERE linked_from_backup_id = ?
                ORDER BY id
                LIMIT 1
                FOR UPDATE`,
              [linked.linked_from_backup_id]
            )
          }
        }
        const [backup] = yield* transaction.queryRows<DeletableBackupRow>(
          `SELECT backup.id, backup.relay_id, backup.target_kind, backup.created_at AS created_at_ms,
                  backup.target_id, backup.storage_id, backup.object_key,
                  backup.restic_snapshot_id, backup.backup_mode, backup.status,
                  backup.repository_id, backup.linked_from_backup_id,
                  backup.linked_from_target_id,
                  (SELECT legacy.legacy_id FROM ${databaseTable("instance_id")} legacy WHERE legacy.id = backup.linked_from_target_id) AS linked_from_legacy_id,
                  EXISTS (
                    SELECT 1 FROM ${databaseTable("backup_repository")} repository
                     WHERE repository.id = backup.repository_id
                       -- Another Relay's, which writes to it itself.
                       AND (repository.relay_id = backup.relay_id
                         OR NOT EXISTS (
                           SELECT 1 FROM ${databaseTable("relay")} relay
                            WHERE relay.id = repository.relay_id
                         ))
                  ) AS repository_present
             FROM ${databaseTable("backup")} backup
            WHERE backup.id = ?
            FOR UPDATE`,
          [input.backupId]
        )
        if (!backup || backup.status === "deleted") {
          return yield* BackupStorageError.make({
            code: "backup_unavailable",
            operation: "backup.delete",
            reason: "This backup is already deleted",
          })
        }
        if (
          input.requestedBy === null &&
          !(yield* stillExpired(transaction, backup, now))
        ) {
          return yield* BackupStorageError.make({
            code: "backup_unavailable",
            operation: "backup.delete",
            reason: "Retention now keeps this backup",
          })
        }
        const tasks = yield* transaction.queryRows<BackupTaskStateRow>(
          `SELECT task.id, task.task_kind, task.status, task.depends_on_task_id,
                  dependency.status AS dependency_status
             FROM ${databaseTable("backup_task")} task
             LEFT JOIN ${databaseTable("backup_task")} dependency
               ON dependency.id = task.depends_on_task_id
            WHERE task.backup_id = ?
            ORDER BY task.created_at ASC, task.id ASC
            FOR UPDATE`,
          [input.backupId]
        )
        const active = (task: BackupTaskStateRow) =>
          task.status === "queued" || task.status === "running"
        if (
          tasks.some((task) => task.task_kind === "restore" && active(task))
        ) {
          return yield* BackupStorageError.make({
            code: "restore_in_progress",
            operation: "backup.delete",
            reason: "Wait for the restore from this backup to finish",
          })
        }
        const [copying] = yield* transaction.queryRows<RowDataPacket>(
          `SELECT 1 FROM ${databaseTable("backup_copy_task")}
            WHERE backup_id = ? AND status IN ('queued', 'running')
            LIMIT 1`,
          [input.backupId]
        )
        if (copying) {
          return yield* BackupStorageError.make({
            code: "copy_in_progress",
            operation: "backup.delete",
            reason: "Wait for the copy of this backup to finish",
          })
        }
        yield* refuseIfFinalDeletionInProgress(transaction, {
          operation: "backup.delete",
          relayId: backup.relay_id,
          targetId: backup.target_id,
          targetKind: backup.target_kind,
        })
        const pending = [...tasks]
          .reverse()
          .find((task) => task.task_kind === "delete" && active(task))
        // Without its repository Hearth has no password to read or forget
        // the snapshot with, and never will: the record is all that's left.
        // A link to another paired Relay's snapshot is only a record too.
        if (
          backup.backup_mode === "incremental" &&
          !backup.repository_present
        ) {
          yield* removeBackupRecord(transaction, {
            backupId: input.backupId,
            now,
            requestedBy: input.requestedBy,
            taskId: pending?.id ?? input.taskId,
          })
          return { kind: "removed" } satisfies BackupDeleteReservation
        }
        // A linked backup shares its archive with the backup it was made as,
        // and each stored copy of it, a Relay's own file or an S3 object,
        // goes with the last backup that still lists it. Ones another keeps
        // are only marked deleted here.
        const shared = yield* transaction.queryRows<
          RowDataPacket & { id: string }
        >(
          `SELECT artifact.id
             FROM ${databaseTable("backup_artifact")} artifact
            WHERE artifact.backup_id = ? AND artifact.status <> 'deleted'
              AND EXISTS (
                SELECT 1
                  FROM ${databaseTable("backup")} other
                  JOIN ${databaseTable("backup_artifact")} other_artifact
                    ON other_artifact.backup_id = other.id
                 WHERE other.id <> ?
                   AND COALESCE(other.linked_from_backup_id, other.id) = ?
                   AND other.status IN ('available', 'deleting')
                   AND other_artifact.status <> 'deleted'
                   AND ((artifact.storage_id IS NULL
                         AND other_artifact.storage_id IS NULL
                         AND other.relay_id = ?)
                     OR (other_artifact.storage_id = artifact.storage_id
                         AND other_artifact.object_key <=> artifact.object_key))
              )`,
          [
            input.backupId,
            input.backupId,
            backup.linked_from_backup_id ?? input.backupId,
            backup.relay_id,
          ]
        )
        if (shared.length > 0) {
          yield* transaction.execute(
            `UPDATE ${databaseTable("backup_artifact")}
                SET status = 'deleted', deleted_at = ?, updated_at = ?
              WHERE id IN (${shared.map(() => "?").join(", ")})`,
            [now, now, ...shared.map((artifact) => artifact.id)]
          )
          const [kept] = yield* transaction.queryRows<RowDataPacket>(
            `SELECT 1 FROM ${databaseTable("backup_artifact")}
              WHERE backup_id = ? AND status <> 'deleted'
              LIMIT 1`,
            [input.backupId]
          )
          if (!kept) {
            yield* removeBackupRecord(transaction, {
              backupId: input.backupId,
              now,
              requestedBy: input.requestedBy,
              taskId: pending?.id ?? input.taskId,
            })
            return { kind: "removed" } satisfies BackupDeleteReservation
          }
        }
        const create = tasks.find((task) => task.task_kind === "create")
        const taskId = pending?.id ?? input.taskId
        const waitsFor = pending
          ? pending.depends_on_task_id &&
            (pending.dependency_status === "queued" ||
              pending.dependency_status === "running")
            ? pending.depends_on_task_id
            : null
          : create && active(create)
            ? create.id
            : null
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup")}
              SET status = 'deleting', updated_at = ?
            WHERE id = ?`,
          [now, input.backupId]
        )
        yield* endWaitingCopies(transaction, { backupId: input.backupId, now })
        if (!pending) {
          yield* transaction.execute(
            `INSERT INTO ${databaseTable("backup_task")}
              (id, backup_id, task_kind, status, depends_on_task_id,
               requested_by, created_at, updated_at)
             VALUES (?, ?, 'delete', 'queued', ?, ?, ?, ?)`,
            [taskId, input.backupId, waitsFor, input.requestedBy, now, now]
          )
        }
        if (waitsFor) {
          return {
            createTaskId: waitsFor,
            kind: "waiting",
          } satisfies BackupDeleteReservation
        }
        const artifacts = yield* transaction.queryRows<BackupArtifactRow>(
          `SELECT artifact.id, artifact.backup_id, artifact.storage_id,
                  artifact.status, artifact.filename, artifact.object_key,
                  artifact.bytes, artifact.checksum_sha256, artifact.error,
                  artifact.error_code
             FROM ${databaseTable("backup_artifact")} artifact
            WHERE artifact.backup_id = ? AND artifact.status <> 'deleted'
            ORDER BY ${backupCopyOrderSql}`,
          [input.backupId]
        )
        return {
          dispatch: {
            artifacts: artifacts.map(dispatchArtifact),
            ...linkedArchive(backup),
            backupId: input.backupId,
            kind: "delete",
            ...(backup.restic_snapshot_id
              ? { snapshotId: backup.restic_snapshot_id }
              : backup.backup_mode === "incremental" && create
                ? { createTaskId: create.id }
                : {}),
            target: { id: backup.target_id, kind: backup.target_kind },
            taskId,
          },
          kind: "dispatch",
        } satisfies BackupDeleteReservation
      })
    )
  }
)

// Deletes a backup's record and everything it lists, with nothing to ask a
// Relay: its delete task, the one already queued or a new one, ends here.
const removeBackupRecord = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    backupId: string
    now: number
    requestedBy: string | null
    taskId: string
  }
) {
  yield* removeBackupTags(transaction, input.backupId)
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup")}
        SET status = 'deleted', deleted_at = ?, updated_at = ?
      WHERE id = ?`,
    [input.now, input.now, input.backupId]
  )
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup_artifact")}
        SET status = 'deleted', deleted_at = COALESCE(deleted_at, ?),
            updated_at = ?
      WHERE backup_id = ? AND status <> 'deleted'`,
    [input.now, input.now, input.backupId]
  )
  yield* transaction.execute(
    `INSERT INTO ${databaseTable("backup_task")}
      (id, backup_id, task_kind, status, requested_by, started_at,
       finished_at, created_at, updated_at)
     VALUES (?, ?, 'delete', 'succeeded', ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE status = 'succeeded', error = NULL,
       error_code = NULL, started_at = COALESCE(started_at, ?),
       finished_at = ?, updated_at = ?`,
    [
      input.taskId,
      input.backupId,
      input.requestedBy,
      input.now,
      input.now,
      input.now,
      input.now,
      input.now,
      input.now,
      input.now,
    ]
  )
})

interface UndispatchedTaskRow extends RowDataPacket {
  backup_id: string
  backup_mode: BackupRow["backup_mode"]
  backup_status: BackupRow["status"]
  repository_present: number | boolean
  status: BackupTaskStatus
  task_kind: BackupRow["task_kind"]
}

/**
 * Settles a queued task Hearth can't send, so its backup leaves the state
 * the task holds it in instead of waiting there for good. A delete whose
 * incremental backup has lost its repository ends with only the record
 * gone, as deleting it again would; anything else fails with why, and its
 * backup goes back to what it was, to be retried or deleted.
 */
export const settleUndispatchableBackupTaskEffect = Effect.fn(
  "backups.settleUndispatchable"
)(function* (input: { code: string; reason: string; taskId: string }) {
  yield* Effect.annotateCurrentSpan({
    "backup.task.id": input.taskId,
    "backup.failure.code": input.code,
  })
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  return yield* database.transaction(
    "backup_settle_undispatchable",
    (transaction) =>
      Effect.gen(function* () {
        const [task] = yield* transaction.queryRows<UndispatchedTaskRow>(
          `SELECT task.backup_id, task.task_kind, task.status,
                backup.status AS backup_status, backup.backup_mode,
                EXISTS (
                  SELECT 1 FROM ${databaseTable("backup_repository")} repository
                   WHERE repository.id = backup.repository_id
                ) AS repository_present
           FROM ${databaseTable("backup_task")} task
           JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
          WHERE task.id = ?
          FOR UPDATE`,
          [input.taskId]
        )
        // Taken by the Relay meanwhile, or already settled.
        if (!task || task.status !== "queued") return "unchanged" as const
        if (
          task.task_kind === "delete" &&
          task.backup_status === "deleting" &&
          task.backup_mode === "incremental" &&
          !task.repository_present
        ) {
          yield* removeBackupRecord(transaction, {
            backupId: task.backup_id,
            now,
            requestedBy: null,
            taskId: input.taskId,
          })
          return "removed" as const
        }
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup_task")}
            SET status = 'failed', error = ?, error_code = ?, finished_at = ?,
                updated_at = ?
          WHERE id = ?`,
          [input.reason.slice(0, 4_096), input.code, now, now, input.taskId]
        )
        if (
          task.task_kind === "create" &&
          (task.backup_status === "queued" || task.backup_status === "running")
        ) {
          yield* endUnmadeBackup(transaction, {
            backupId: task.backup_id,
            code: input.code,
            now,
            reason: input.reason,
          })
        }
        if (task.task_kind === "delete" && task.backup_status === "deleting") {
          yield* restoreStatusAfterFailedDelete(transaction, {
            backupId: task.backup_id,
            code: input.code,
            now,
            reason: input.reason,
          })
        }
        return "failed" as const
      })
  )
})

// A backup whose create Hearth ended itself: it was never made, and neither
// were its copies.
const endUnmadeBackup = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: { backupId: string; code: string | null; now: number; reason: string }
) {
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup")}
        SET status = 'failed', completed_at = ?, updated_at = ?
      WHERE id = ?`,
    [input.now, input.now, input.backupId]
  )
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup_artifact")}
        SET status = 'failed', error = ?, error_code = ?,
            completed_at = ?, updated_at = ?
      WHERE backup_id = ? AND status IN ('queued', 'running')`,
    [input.reason, input.code, input.now, input.now, input.backupId]
  )
})

/**
 * Cancels a create in Hearth's own record, for one its Relay never received
 * or can't be asked about, so a backup waiting on a Relay that's away
 * doesn't wait for good. A Relay that has it after all is told to stop it on
 * the next pass (`createsToStopEffect`); one that had already finished it
 * reports so, and the backup it made is kept. False when the create had
 * ended.
 */
export const cancelCreateInHearthEffect = Effect.fn(
  "backups.cancelCreateInHearth"
)(function* (taskId: string) {
  yield* Effect.annotateCurrentSpan({ "backup.task.id": taskId })
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const reason = "Cancelled by user"
  return yield* database
    .transaction("backup_cancel_create", (transaction) =>
      Effect.gen(function* () {
        const [task] = yield* transaction.queryRows<
          Pick<UndispatchedTaskRow, "backup_id" | "backup_status" | "status"> &
            RowDataPacket
        >(
          `SELECT task.backup_id, task.status, backup.status AS backup_status
             FROM ${databaseTable("backup_task")} task
             JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
            WHERE task.id = ? AND task.task_kind = 'create'
            FOR UPDATE`,
          [taskId]
        )
        if (!task || (task.status !== "queued" && task.status !== "running")) {
          return false
        }
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup_task")}
              SET status = 'cancelled', error = ?, error_code = NULL,
                  finished_at = ?, updated_at = ?
            WHERE id = ?`,
          [reason, now, now, taskId]
        )
        if (
          task.backup_status === "queued" ||
          task.backup_status === "running"
        ) {
          yield* endUnmadeBackup(transaction, {
            backupId: task.backup_id,
            code: null,
            now,
            reason,
          })
        }
        return true
      })
    )
    .pipe(retryDeadlocks)
})

// A delete that didn't finish leaves each artifact as valid as it was
// before: one it was deleting is available again, a failed one stays
// failed. The backup follows its artifacts.
const restoreStatusAfterFailedDelete = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    backupId: string
    code: string | null
    now: number
    reason: string | null
  }
) {
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup_artifact")}
        SET status = 'available', error = ?, error_code = ?, updated_at = ?
      WHERE backup_id = ? AND status = 'deleting'`,
    [input.reason, input.code, input.now, input.backupId]
  )
  yield* transaction.execute(
    `UPDATE ${databaseTable("backup")} backup
        SET backup.status = CASE
              WHEN EXISTS (
                SELECT 1 FROM ${databaseTable("backup_artifact")} artifact
                 WHERE artifact.backup_id = backup.id
                   AND artifact.status = 'available'
              ) THEN 'available'
              ELSE 'failed'
            END,
            backup.updated_at = ?
      WHERE backup.id = ?`,
    [input.now, input.backupId]
  )
})

type WaitingCopyRow = RowDataPacket & {
  artifact_id: string
  backup_id: string
  bytes: number | string | null
  object_key: string | null
  place: number | string
  relay_id: string
  reserved_bytes: number | string | null
  seen_by: number | string | null
  storage_id: string
}

// Full backups' bucket copies a Relay reported uploading that Hearth hasn't
// seen in the bucket yet, each numbered among its destination's by when
// Hearth must have seen it. A copy Hearth's own copy worker makes is that
// worker's.
const waitingCopies = (where: string) => `
  SELECT artifact.id AS artifact_id, artifact.backup_id,
         artifact.storage_id, artifact.object_key, artifact.bytes,
         artifact.seen_by, backup.relay_id, task.reserved_bytes,
         ROW_NUMBER() OVER (
           PARTITION BY artifact.storage_id
           ORDER BY artifact.seen_by ASC, artifact.id ASC
         ) AS place
    FROM ${databaseTable("backup_artifact")} artifact
    JOIN ${databaseTable("backup")} backup ON backup.id = artifact.backup_id
    JOIN ${databaseTable("backup_task")} task
      ON task.backup_id = backup.id AND task.task_kind = 'create'
     AND task.status = 'succeeded'
   WHERE artifact.status = 'running' AND artifact.storage_id IS NOT NULL
     AND artifact.completed_at IS NULL AND artifact.seen_by IS NOT NULL
     AND backup.backup_mode = 'full'
     AND backup.status NOT IN ('deleting', 'deleted')
     AND artifact.id NOT IN (
       SELECT destination_artifact_id
         FROM ${databaseTable("backup_copy_task")})
     AND ${where}`

const waitingCopy = (now: number) => (row: WaitingCopyRow) => ({
  artifactId: row.artifact_id,
  backupId: row.backup_id,
  late:
    row.seen_by !== null &&
    safeDatabaseNumber(row.seen_by, "bucket copy deadline") < now,
  maxBytes: nullableDatabaseNumber(row.reserved_bytes, "backup reservation"),
  objectKey: row.object_key,
  relayId: row.relay_id,
  reportedBytes: nullableDatabaseNumber(row.bytes, "backup artifact bytes"),
  storageId: row.storage_id,
})

/**
 * Bucket copies waiting to be seen that a look can look for, late ones
 * among them, by when Hearth must have seen each: at most `limit`, and at
 * most `perDestination` of one destination's, so one bucket never fills a
 * look, leaving out destinations (`resting`) and copies Hearth is leaving
 * alone a while. Answers too whether more are waiting than it took.
 */
export const waitingBucketCopiesEffect = Effect.fn(
  "backups.waitingBucketCopies"
)(function* (input: {
  limit: number
  now: number
  perDestination: number
  resting: ReadonlyArray<string>
}) {
  const database = yield* Database
  const rows = yield* database.queryRows<WaitingCopyRow>(
    "backup_waiting_bucket_copies",
    `SELECT * FROM (${waitingCopies(
      [
        "(artifact.check_after IS NULL OR artifact.check_after <= ?)",
        ...(input.resting.length > 0
          ? [
              `artifact.storage_id NOT IN (${input.resting.map(() => "?").join(", ")})`,
            ]
          : []),
      ].join(" AND ")
    )}) waiting
      WHERE place <= ?
      ORDER BY seen_by ASC, artifact_id ASC
      LIMIT ?`,
    [input.now, ...input.resting, input.perDestination, input.limit]
  )
  return {
    copies: rows.map(waitingCopy(input.now)),
    more:
      rows.length === input.limit ||
      rows.some((row) => Number(row.place) === input.perDestination),
  }
})

/**
 * Settles a bucket copy Hearth looked for: available, at the size Hearth
 * saw, or failed, saying why. Only a copy still waiting is settled, so a
 * look that ends after the backup was deleted brings nothing back, and a
 * backup being deleted keeps that state. Answers whether it settled one.
 */
export const settleBucketCopyEffect = Effect.fn("backups.settleBucketCopy")(
  function* (input: {
    artifactId: string
    backupId: string
    // What Hearth looked for: settled only while the copy is still that.
    looked: { bytes: number | null; objectKey: string | null }
    outcome:
      | { bytes: number; kind: "seen" }
      | { code: string; kind: "failed"; reason: string }
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("backup_settle_bucket_copy", (transaction) =>
      Effect.gen(function* () {
        // The backup first, as a report of it takes it, so two copies
        // settling at once each see the other's outcome.
        const [backup] = yield* transaction.queryRows<
          RowDataPacket & { status: string }
        >(
          `SELECT status FROM ${databaseTable("backup")}
            WHERE id = ? FOR UPDATE`,
          [input.backupId]
        )
        if (!backup || backup.status === "deleting" || backup.status === "deleted") {
          return false
        }
        const seen = input.outcome.kind === "seen"
        const settled = yield* transaction.execute(
          `UPDATE ${databaseTable("backup_artifact")}
              SET status = ?, bytes = ?, error = ?, error_code = ?,
                  completed_at = ?, check_after = NULL, updated_at = ?
            WHERE id = ? AND backup_id = ? AND status = 'running'
              AND completed_at IS NULL
              AND bytes <=> ? AND object_key <=> ?
              AND ${notACopy}`,
          [
            seen ? "available" : "failed",
            input.outcome.kind === "seen"
              ? input.outcome.bytes
              : input.looked.bytes,
            input.outcome.kind === "failed" ? input.outcome.reason : null,
            input.outcome.kind === "failed" ? input.outcome.code : null,
            now,
            now,
            input.artifactId,
            input.backupId,
            input.looked.bytes,
            input.looked.objectKey,
            input.backupId,
          ]
        )
        if (settled.affectedRows === 0) return false
        const status = yield* backupStatusFromCopies(
          transaction,
          input.backupId
        )
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup")}
              SET status = ?,
                  completed_at = CASE WHEN ? = 'running' THEN completed_at
                                 ELSE COALESCE(completed_at, ?) END,
                  updated_at = ?
            WHERE id = ?`,
          [status, status, now, now, input.backupId]
        )
        return true
      })
    )
  }
)

/**
 * Leaves a bucket copy a look couldn't settle alone `until` then, while it
 * still waits.
 */
export const restBucketCopyEffect = Effect.fn("backups.restBucketCopy")(
  function* (input: { artifactId: string; until: number }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    yield* database.execute(
      "backup_rest_bucket_copy",
      `UPDATE ${databaseTable("backup_artifact")}
          SET check_after = ?, updated_at = ?
        WHERE id = ? AND status = 'running' AND completed_at IS NULL`,
      [input.until, now, input.artifactId]
    )
  }
)

/**
 * The backup and resource a create was sent for, as Hearth has it, to tell
 * the create a Relay holds under its ID from another task.
 */
export const createTaskIdentityEffect = Effect.fn("backups.createIdentity")(
  function* (taskId: string) {
    const database = yield* Database
    const [row] = yield* database.queryRows<
      Pick<BackupRow, "target_id" | "target_kind"> & {
        backup_id: string
      } & RowDataPacket
    >(
      "backup_create_identity",
      `SELECT task.backup_id, backup.target_kind, backup.target_id
         FROM ${databaseTable("backup_task")} task
         JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
        WHERE task.id = ? AND task.task_kind = 'create'
        LIMIT 1`,
      [taskId]
    )
    return row
      ? {
          backupId: row.backup_id,
          kind: "create" as const,
          target: { id: row.target_id, kind: row.target_kind },
        }
      : null
  }
)

/**
 * Whether a create is still to be made. A pass sends the creates it listed
 * one after another, so one can be cancelled, or its backup deleted, before
 * its turn comes.
 */
export const createStillWantedEffect = Effect.fn("backups.createStillWanted")(
  function* (taskId: string) {
    const database = yield* Database
    const rows = yield* database.queryRows(
      "backup_create_still_wanted",
      `SELECT task.id
         FROM ${databaseTable("backup_task")} task
         JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
        WHERE task.id = ? AND task.status IN ('queued', 'running')
          AND backup.status NOT IN ('deleting', 'deleted')`,
      [taskId]
    )
    return rows.length > 0
  }
)

/**
 * A create Hearth still counts as queued for a backup being deleted, which
 * its Relay says it never received: it's cancelled here, so the delete
 * waiting on it can go.
 */
export const cancelUnsentCreateEffect = Effect.fn("backups.cancelUnsentCreate")(
  function* (taskId: string) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const result = yield* database.execute(
      "backup_cancel_unsent_create",
      `UPDATE ${databaseTable("backup_task")} task
         JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
          SET task.status = 'cancelled',
              task.error = 'Cancelled before its Relay started it',
              task.finished_at = ?, task.updated_at = ?
        WHERE task.id = ? AND task.task_kind = 'create'
          AND task.status IN ('queued', 'running')
          AND backup.status IN ('deleting', 'deleted')`,
      [now, now, taskId]
    )
    return result.affectedRows > 0
  }
)

/**
 * How far Hearth has read a Relay's backup task journal: the Relay's own time
 * of the newest change Hearth has applied, or null before its first read.
 */
export const backupTasksReadAtEffect = Effect.fn("backups.tasksReadAt")(
  function* (relayId: string) {
    const database = yield* Database
    const [row] = yield* database.queryRows<
      RowDataPacket & { read_at: number | string | null }
    >(
      "backup_tasks_read_at",
      `SELECT backup_tasks_read_at AS read_at
         FROM ${databaseTable("relay")}
        WHERE id = ?`,
      [relayId]
    )
    return nullableDatabaseNumber(row?.read_at ?? null, "backup tasks read")
  }
)

/**
 * Records that Hearth has applied a Relay's backup task changes as far as
 * `at`, by the Relay's clock. It never moves back, so passes running side by
 * side only ever read some changes again.
 */
export const markBackupTasksReadEffect = Effect.fn("backups.markTasksRead")(
  function* (relayId: string, at: number) {
    const database = yield* Database
    yield* database.execute(
      "backup_tasks_mark_read",
      `UPDATE ${databaseTable("relay")}
          SET backup_tasks_read_at = GREATEST(COALESCE(backup_tasks_read_at, 0), ?)
        WHERE id = ?`,
      [at, relayId]
    )
  }
)

/**
 * The backup tasks Hearth still has queued or running on a Relay, whose
 * standing there each pass asks after by ID.
 */
export const unfinishedBackupTaskIdsEffect = Effect.fn(
  "backups.unfinishedTaskIds"
)(function* (relayId: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<RowDataPacket & { id: string }>(
    "backup_unfinished_task_ids",
    `SELECT task.id
       FROM ${databaseTable("backup_task")} task
       JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
      WHERE backup.relay_id = ? AND task.status IN ('queued', 'running')
      ORDER BY task.created_at ASC, task.id ASC
      LIMIT 1000`,
    [relayId]
  )
  return rows.map((row) => row.id)
})

/**
 * The creates among a Relay's queued and running tasks that it should stop:
 * those whose backup is being deleted, or is gone, and those cancelled in
 * Hearth while the Relay couldn't be asked. And the ones of deleted backups
 * Hearth still waits on that the Relay doesn't have at all.
 */
export const createsToStopEffect = Effect.fn("backups.createsToStop")(
  function* (relayId: string, relayTaskIds: ReadonlyArray<string>) {
    const database = yield* Database
    const rows = yield* database.queryRows<
      { id: string; status: BackupTaskStatus } & RowDataPacket
    >(
      "backup_creates_to_stop",
      `SELECT task.id, task.status
       FROM ${databaseTable("backup_task")} task
       JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
      WHERE backup.relay_id = ? AND task.task_kind = 'create'
        AND ((backup.status IN ('deleting', 'deleted')
              AND task.status IN ('queued', 'running'))
          OR ((backup.status IN ('deleting', 'deleted')
                OR task.status = 'cancelled')
              AND task.id IN (${relayTaskIds.length > 0 ? relayTaskIds.map(() => "?").join(", ") : "NULL"})))`,
      [relayId, ...relayTaskIds]
    )
    return rows
  }
)

/**
 * Removes a backup of a Relay since removed from the catalog, and leaves what
 * it stored. Its repository's record stays too: it holds the only password
 * that opens the files, and the Relay, added again, backs up into them.
 */
export const forgetBackupEffect = Effect.fn("backups.forget")(function* (
  backupId: string
) {
  const database = yield* Database
  return yield* database.transaction("backup_forget", (transaction) =>
    Effect.gen(function* () {
      const backup = (yield* transaction.queryRows<
        Pick<BackupRow, "relay_id" | "target_id" | "target_kind"> &
          RowDataPacket
      >(
        `SELECT relay_id, target_kind, target_id
             FROM ${databaseTable("backup")}
            WHERE id = ?
            LIMIT 1
            FOR UPDATE`,
        [backupId]
      ))[0]
      if (!backup) return "not_found" as const
      // Pairing locks this same primary-key lookup before inserting, so an
      // absent Relay stays absent until this forget transaction commits.
      const relay = (yield* transaction.queryRows<
        { id: string } & RowDataPacket
      >(
        `SELECT id
             FROM ${databaseTable("relay")}
            WHERE id = ?
            LIMIT 1
            FOR UPDATE`,
        [backup.relay_id]
      ))[0]
      if (relay) return "relay_present" as const
      yield* transaction.execute(
        `DELETE FROM ${databaseTable("backup_download_share")}
          WHERE backup_id = ?`,
        [backupId]
      )
      yield* transaction.execute(
        `DELETE FROM ${databaseTable("resource_deletion")}
          WHERE backup_id = ?`,
        [backupId]
      )
      yield* removeBackupTags(transaction, backupId)
      const result = yield* transaction.execute(
        `DELETE FROM ${databaseTable("backup")} WHERE id = ?`,
        [backupId]
      )
      yield* transaction.execute(
        `DELETE FROM ${databaseTable("backup_policy")}
          WHERE relay_id = ? AND target_kind = ? AND target_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM ${databaseTable("backup")}
               WHERE relay_id = ? AND target_kind = ? AND target_id = ?
            )`,
        [
          backup.relay_id,
          backup.target_kind,
          backup.target_id,
          backup.relay_id,
          backup.target_kind,
          backup.target_id,
        ]
      )
      return result.affectedRows === 1 ? ("forgotten" as const) : "not_found"
    })
  )
})

export const forgetRelayBackupsEffect = Effect.fn("backups.forgetRelay")(
  function* (relayId: string) {
    const database = yield* Database
    return yield* database.transaction("backup_forget_relay", (transaction) =>
      Effect.gen(function* () {
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("backup_download_share")}
            WHERE backup_id IN (
              SELECT id FROM ${databaseTable("backup")} WHERE relay_id = ?
            )`,
          [relayId]
        )
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("resource_deletion")}
            WHERE relay_id = ?`,
          [relayId]
        )
        yield* transaction.execute(
          `DELETE m FROM ${databaseTable("tag_member")} m JOIN ${databaseTable("backup")} b ON b.id=m.subject_id WHERE b.relay_id=?`,
          [relayId]
        )
        const result = yield* transaction.execute(
          `DELETE FROM ${databaseTable("backup")} WHERE relay_id = ?`,
          [relayId]
        )
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("backup_policy")} WHERE relay_id = ?`,
          [relayId]
        )
        return result.affectedRows
      })
    )
  }
)

export type BackupExportReservation =
  | {
      expiresAt: number
      filename: string
      kind: "ready"
    }
  | {
      dispatch: BackupExportDispatch
      kind: "dispatch"
    }

// An export from before there were formats is a zip.
function storedExportFormat(stored: string | null): BackupDownloadFormat {
  return backupDownloadFormatSchema.safeParse(stored).data ?? "zip"
}

/**
 * How a snapshot's latest export in a format is coming along: `preparing`, `ready` to
 * sign until it expires, `failed`, or `none` when there's none to use.
 */
export const backupExportStateEffect = Effect.fn("backups.exportState")(
  function* (backupId: string, format: BackupDownloadFormat) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const rows = yield* database.queryRows<
      {
        created_at: number
        finished_at: number | null
        reserved_bytes: number | string | null
        status: BackupRow["task_status"]
      } & RowDataPacket
    >(
      "backup_export_state",
      `SELECT task.status, task.reserved_bytes, task.created_at,
              task.finished_at
         FROM ${databaseTable("backup_task")} task
        WHERE task.backup_id = ? AND task.task_kind = 'export'
          AND COALESCE(task.export_format, 'zip') = ?
        ORDER BY task.created_at DESC, task.id DESC
        LIMIT 1`,
      [backupId, format]
    )
    const latest = rows[0]
    if (!latest) return { state: "none" as const }
    if (latest.status === "queued" || latest.status === "running") {
      return { state: "preparing" as const }
    }
    if (latest.status !== "succeeded") return { state: "failed" as const }
    const expiresAt =
      (latest.finished_at ?? latest.created_at) +
      clampBackupExportTtlMs(
        // Export tasks store the requested TTL (ms) in reserved_bytes.
        nullableDatabaseNumber(latest.reserved_bytes, "export ttl") ??
          BACKUP_EXPORT_TTL_MIN_MS
      )
    return expiresAt > now
      ? { state: "ready" as const }
      : { state: "none" as const }
  }
)

export const reserveBackupExportEffect = Effect.fn("backups.reserveExport")(
  function* (input: {
    backupId: string
    /** Left out, its target's usual one. */
    format?: BackupDownloadFormat | undefined
    replaceFailed?: boolean
    requestedBy: string
    requireFullTtl?: boolean
    taskId: string
    ttlMs: number
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const ttlMs = clampBackupExportTtlMs(input.ttlMs)
    return yield* database.transaction("backup_reserve_export", (transaction) =>
      Effect.gen(function* () {
        const backups = yield* transaction.queryRows<BackupRow>(
          `SELECT backup.id, backup.relay_id, backup.target_kind,
                  backup.target_id, backup.restic_snapshot_id
             FROM ${databaseTable("backup")} backup
            WHERE backup.id = ? AND backup.status = 'available'
              AND backup.backup_mode = 'incremental'
              AND backup.artifact_kind = 'restic_snapshot'
              AND backup.restic_snapshot_id IS NOT NULL
            FOR UPDATE`,
          [input.backupId]
        )
        const backup = backups[0]
        const snapshotId = backup?.restic_snapshot_id
        if (!backup || !snapshotId) {
          return yield* BackupStorageError.make({
            code: "backup_unavailable",
            operation: "backup.export",
            reason: "Only available incremental snapshots can be exported",
          })
        }
        yield* refuseIfFinalDeletionInProgress(transaction, {
          operation: "backup.export",
          relayId: backup.relay_id,
          targetId: backup.target_id,
          targetKind: backup.target_kind,
        })
        const formats = backupDownloadFormats(backup.target_kind)
        const format = input.format ?? formats[0]
        if (!formats.includes(format)) {
          return yield* BackupStorageError.make({
            code: "backup_unavailable",
            operation: "backup.export",
            reason: `This backup downloads as ${formats.join(", ")}`,
          })
        }
        const filename = backupExportFilename(backup.id, format)
        const existing = yield* transaction.queryRows<
          {
            created_at: number
            finished_at: number | null
            id: string
            reserved_bytes: number | string | null
            status: BackupRow["task_status"]
          } & RowDataPacket
        >(
          `SELECT task.id, task.status, task.reserved_bytes, task.created_at,
                  task.finished_at
             FROM ${databaseTable("backup_task")} task
            WHERE task.backup_id = ? AND task.task_kind = 'export'
              AND COALESCE(task.export_format, 'zip') = ?
            ORDER BY task.created_at DESC, task.id DESC
            LIMIT 1
            FOR UPDATE`,
          [input.backupId, format]
        )
        const latest = existing[0]
        const dispatchFor = (taskId: string): BackupExportDispatch => ({
          backupId: backup.id,
          format,
          kind: "export",
          snapshotId,
          target: { id: backup.target_id, kind: backup.target_kind },
          taskId,
          ttlMs,
        })
        const pruneOlderExportTasks = (keepTaskId: string) =>
          transaction.execute(
            `DELETE FROM ${databaseTable("backup_task")}
              WHERE backup_id = ? AND task_kind = 'export'
                AND COALESCE(export_format, 'zip') = ?
                AND status IN ('succeeded', 'failed', 'cancelled')
                AND id <> ?`,
            [input.backupId, format, keepTaskId]
          )
        if (latest?.status === "succeeded") {
          const storedTtl = clampBackupExportTtlMs(
            // Export tasks store the requested TTL (ms) in reserved_bytes.
            nullableDatabaseNumber(latest.reserved_bytes, "export ttl") ??
              BACKUP_EXPORT_TTL_MIN_MS
          )
          const expiresAt =
            (latest.finished_at ?? latest.created_at) + storedTtl
          if (
            canReuseBackupExport({
              remainingMs: expiresAt - now,
              requestedTtlMs: ttlMs,
              requireFullTtl: input.requireFullTtl !== false,
            })
          ) {
            yield* pruneOlderExportTasks(latest.id)
            return {
              expiresAt,
              filename,
              kind: "ready",
            } satisfies BackupExportReservation
          }
        }
        if (
          latest &&
          (latest.status === "queued" || latest.status === "running")
        ) {
          return {
            dispatch: {
              ...dispatchFor(latest.id),
              ttlMs: clampBackupExportTtlMs(
                // Export tasks store the requested TTL (ms) in reserved_bytes.
                nullableDatabaseNumber(latest.reserved_bytes, "export ttl") ??
                  ttlMs
              ),
            },
            kind: "dispatch",
          } satisfies BackupExportReservation
        }
        if (
          latest &&
          (latest.status === "failed" || latest.status === "cancelled") &&
          input.replaceFailed === false
        ) {
          return yield* BackupStorageError.make({
            code: "backup_unavailable",
            operation: "backup.export",
            reason: "The snapshot export failed",
          })
        }
        yield* pruneOlderExportTasks(input.taskId)
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("backup_task")}
            (id, backup_id, task_kind, status, reserved_bytes, requested_by,
             export_format, created_at, updated_at)
           VALUES (?, ?, 'export', 'queued', ?, ?, ?, ?, ?)`,
          // reserved_bytes holds the export TTL in milliseconds, not a byte count.
          [
            input.taskId,
            input.backupId,
            ttlMs,
            input.requestedBy,
            format,
            now,
            now,
          ]
        )
        return {
          dispatch: dispatchFor(input.taskId),
          kind: "dispatch",
        } satisfies BackupExportReservation
      })
    )
  }
)

export interface BackupRepositorySecret {
  id: string
  password: string
  storageId: string | null
}

export const ensureBackupRepositoryEffect = Effect.fn(
  "backups.ensureRepository"
)(function* (input: {
  relayId: string
  storageId: string | null
  targetId: string
  targetKind: BackupTargetKind
}) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  return yield* database.transaction(
    "backup_repository_ensure",
    (transaction) =>
      Effect.gen(function* () {
        const storage = input.storageId
          ? (yield* lockBackupStorageRows(transaction, [input.storageId])).get(
              input.storageId
            )
          : undefined
        if (
          input.storageId &&
          (!storage || !storage.enabled || Boolean(storage.deleting))
        ) {
          return yield* BackupStorageError.make({
            code: "storage_unavailable",
            operation: "backup.repository.ensure",
            reason: "The selected backup destination is unavailable",
          })
        }
        const repository = yield* loadOrCreateBackupRepository(transaction, {
          destinationObjectPrefix: storage?.object_prefix ?? "",
          now,
          relayId: input.relayId,
          storageId: input.storageId,
          targetId: input.targetId,
          targetKind: input.targetKind,
        })
        return {
          id: repository.id,
          objectPrefix: repository.objectPrefix,
          password: repository.password,
          storageId: repository.storageId,
        }
      })
  )
})

export const loadBackupRepositoryPasswordEffect = Effect.fn(
  "backups.repositoryPassword"
)(function* (backupId: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    {
      id: string
      password_ciphertext: string
      storage_id: string | null
    } & RowDataPacket
  >(
    "backup_repository_password",
    `SELECT repository.id, repository.password_ciphertext,
            repository.storage_id
       FROM ${databaseTable("backup")} backup
       JOIN ${databaseTable("backup_repository")} repository
         ON repository.id = backup.repository_id
      WHERE backup.id = ?
      LIMIT 1`,
    [backupId]
  )
  const row = rows[0]
  if (!row) {
    return yield* BackupStorageError.make({
      code: "repository_missing",
      operation: "backup.dispatch",
      reason: "Hearth no longer has this backup's restic repository",
    })
  }
  return {
    id: row.id,
    password: yield* decryptRepositoryPassword(row.password_ciphertext),
    storageId: row.storage_id,
  } satisfies BackupRepositorySecret
})

export const reserveBackupCopyEffect = Effect.fn("backups.reserveCopy")(
  function* (input: {
    artifactKind: BackupRow["artifact_kind"]
    backupId: string
    filename: string | null
    relayId: string
    requestedBy: string
    sourceArtifactId: string
    storageId: string
    targetId: string
    targetKind: BackupRow["target_kind"]
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("backup_copy_reserve", (transaction) =>
      Effect.gen(function* () {
        yield* refuseIfFinalDeletionInProgress(transaction, {
          operation: "backup.copy",
          relayId: input.relayId,
          targetId: input.targetId,
          targetKind: input.targetKind,
        })
        const source = (yield* transaction.queryRows<
          { id: string } & RowDataPacket
        >(
          `SELECT artifact.id
             FROM ${databaseTable("backup")} backup
             JOIN ${databaseTable("backup_artifact")} artifact
               ON artifact.backup_id = backup.id
            WHERE backup.id = ? AND backup.status = 'available'
              AND artifact.id = ? AND artifact.status = 'available'
            LIMIT 1
            FOR UPDATE`,
          [input.backupId, input.sourceArtifactId]
        ))[0]
        if (!source) {
          return yield* BackupStorageError.make({
            code: "backup_unavailable",
            operation: "backup.copy",
            reason: "A successful backup file is required before copying",
          })
        }
        if (input.artifactKind === "restic_snapshot") {
          return yield* BackupStorageError.make({
            code: "storage_unavailable",
            operation: "backup.copy",
            reason: "Incremental snapshots cannot be copied to S3",
          })
        }
        const storage = (yield* transaction.queryRows<BackupStorageKeyRow>(
          `SELECT id, object_prefix, owner_user_id, bucket, region, endpoint,
                  enabled, deleting
               FROM ${databaseTable("backup_storage")}
              WHERE id = ? AND enabled = TRUE AND deleting = FALSE
              LIMIT 1`,
          [input.storageId]
        ))[0]
        const use = backupDestinationUse(
          storage ? { ...storage, ownerUserId: storage.owner_user_id } : null,
          {
            platformTarget: input.targetKind === "platform",
            userId: input.requestedBy,
          }
        )
        if (!storage || use === "unavailable" || use === "platform_only") {
          return yield* BackupStorageError.make({
            code: "storage_unavailable",
            operation: "backup.copy",
            reason: backupDestinationRefusal(
              use === "platform_only" ? use : "unavailable"
            ),
          })
        }
        if (!storage.owner_user_id && input.targetKind !== "platform")
          yield* requireBackupStorageRoom(
            transaction,
            input.relayId,
            "backup.copy"
          )
        const existing = (yield* transaction.queryRows<BackupArtifactRow>(
          `SELECT artifact.id, artifact.backup_id, artifact.storage_id,
                    artifact.status, artifact.filename, artifact.object_key,
                    artifact.bytes, artifact.checksum_sha256, artifact.error,
            artifact.error_code
               FROM ${databaseTable("backup_artifact")} artifact
              WHERE artifact.backup_id = ? AND artifact.destination_key = ?
              LIMIT 1`,
          [input.backupId, input.storageId]
        ))[0]
        if (
          existing &&
          (existing.status === "available" ||
            existing.status === "queued" ||
            existing.status === "running")
        ) {
          return yield* BackupStorageError.make({
            code: "storage_unavailable",
            operation: "backup.copy",
            reason:
              existing.status === "available"
                ? "This backup is already stored on that destination"
                : "This backup is already copying to that destination",
          })
        }
        const objectKey = backupObjectKey({
          artifactKind: input.artifactKind,
          backupId: input.backupId,
          installationId: kilnInstallationId(),
          objectPrefix: storage.object_prefix,
          relayId: input.relayId,
          targetId: input.targetId,
          targetKind: input.targetKind,
        })
        const artifactId = existing?.id ?? randomUUID()
        if (existing) {
          yield* transaction.execute(
            `UPDATE ${databaseTable("backup_artifact")}
                SET status = 'queued', object_key = ?, filename = ?,
                    error = NULL, error_code = NULL, completed_at = NULL,
                    deleted_at = NULL,
                    updated_at = ?
              WHERE id = ?`,
            [objectKey, input.filename, now, artifactId]
          )
        } else {
          yield* transaction.execute(
            `INSERT INTO ${databaseTable("backup_artifact")}
              (id, backup_id, destination_key, storage_id, status, filename,
               object_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
            [
              artifactId,
              input.backupId,
              input.storageId,
              input.storageId,
              input.filename,
              objectKey,
              now,
              now,
            ]
          )
        }
        const taskId = randomUUID()
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("backup_copy_task")}
            (id, backup_id, source_artifact_id, destination_artifact_id,
             status, requested_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             id = VALUES(id), source_artifact_id = VALUES(source_artifact_id),
             status = 'queued', requested_by = VALUES(requested_by),
             error = NULL, started_at = NULL, finished_at = NULL,
             updated_at = VALUES(updated_at)`,
          [
            taskId,
            input.backupId,
            input.sourceArtifactId,
            artifactId,
            input.requestedBy,
            now,
            now,
          ]
        )
        return { artifactId, objectKey, taskId }
      })
    )
  }
)

export const listRunnableBackupCopyTaskIdsEffect = Effect.fn(
  "backups.listRunnableCopies"
)(function* () {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const rows = yield* database.queryRows<{ id: string } & RowDataPacket>(
    "backup_copy_runnable_list",
    `SELECT id
       FROM ${databaseTable("backup_copy_task")}
      WHERE status = 'queued'
         OR (status = 'running' AND updated_at < ?)
      ORDER BY created_at ASC, id ASC`,
    [now - BACKUP_COPY_STALE_MS]
  )
  return rows.map((row) => row.id)
})

export const claimBackupCopyTaskEffect = Effect.fn("backups.claimCopy")(
  function* (taskId: string) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("backup_copy_claim", (transaction) =>
      Effect.gen(function* () {
        const task = (yield* transaction.queryRows<BackupCopyTaskRow>(
          `SELECT task.id AS task_id, task.backup_id, task.requested_by,
                    COALESCE(backup.linked_from_backup_id, backup.id)
                      AS archive_id,
                    task.source_artifact_id, task.destination_artifact_id,
                    backup.relay_id, backup.target_kind, backup.target_id,
                    backup.artifact_kind, backup.bytes AS backup_bytes,
                    backup.checksum_sha256 AS backup_checksum_sha256,
                    source.storage_id AS source_storage_id,
                    source.object_key AS source_object_key,
                    source.bytes AS source_bytes,
                    source.checksum_sha256 AS source_checksum_sha256,
                    destination.storage_id AS destination_storage_id,
                    destination.object_key AS destination_object_key,
                    COALESCE(source.filename, backup.filename) AS filename
               FROM ${databaseTable("backup_copy_task")} task
               JOIN ${databaseTable("backup")} backup ON backup.id = task.backup_id
               JOIN ${databaseTable("backup_artifact")} source
                 ON source.id = task.source_artifact_id
               JOIN ${databaseTable("backup_artifact")} destination
                 ON destination.id = task.destination_artifact_id
              WHERE task.id = ?
                AND (task.status = 'queued'
                  OR (task.status = 'running'
                    AND task.updated_at < ?))
                AND source.status = 'available'
                AND destination.storage_id IS NOT NULL
                AND destination.object_key IS NOT NULL
              LIMIT 1
              FOR UPDATE`,
          [taskId, now - BACKUP_COPY_STALE_MS]
        ))[0]
        if (!task) return null
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup_copy_task")}
              SET status = 'running', error = NULL, started_at = ?,
                  finished_at = NULL, updated_at = ?
            WHERE id = ?`,
          [now, now, task.task_id]
        )
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup_artifact")}
              SET status = 'running', error = NULL, error_code = NULL,
                  updated_at = ?
            WHERE id = ?`,
          [now, task.destination_artifact_id]
        )
        return {
          archiveId: task.archive_id,
          artifactKind: task.artifact_kind,
          backupId: task.backup_id,
          bytes: nullableDatabaseNumber(
            task.source_bytes ?? task.backup_bytes,
            "backup copy bytes"
          ),
          checksumSha256:
            task.source_checksum_sha256 ?? task.backup_checksum_sha256,
          destinationArtifactId: task.destination_artifact_id,
          destinationObjectKey: task.destination_object_key,
          destinationStorageId: task.destination_storage_id,
          filename: task.filename,
          relayId: task.relay_id,
          requestedBy: task.requested_by,
          sourceArtifactId: task.source_artifact_id,
          sourceObjectKey: task.source_object_key,
          sourceStorageId: task.source_storage_id,
          targetId: task.target_id,
          targetKind: task.target_kind,
          taskId: task.task_id,
        } satisfies ClaimedBackupCopyTask
      })
    )
  }
)

export const completeBackupCopyTaskEffect = Effect.fn("backups.completeCopy")(
  function* (input: {
    artifactId: string
    backupId: string
    bytes: number | null
    checksumSha256: string | null
    error: string | null
    filename: string | null
    ok: boolean
    taskId: string
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    yield* database.transaction("backup_copy_complete", (transaction) =>
      Effect.gen(function* () {
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup_artifact")}
              SET status = ?, filename = ?, bytes = ?, checksum_sha256 = ?,
                  error = ?, error_code = ?, completed_at = ?, updated_at = ?
            WHERE id = ? AND backup_id = ?`,
          [
            input.ok ? "available" : "failed",
            input.filename,
            input.ok ? input.bytes : null,
            input.ok ? input.checksumSha256 : null,
            input.error,
            input.error ? backupFailureCodeFromMessage(input.error) : null,
            now,
            now,
            input.artifactId,
            input.backupId,
          ]
        )
        yield* transaction.execute(
          `UPDATE ${databaseTable("backup_copy_task")}
              SET status = ?, error = ?, finished_at = ?, updated_at = ?
            WHERE id = ?`,
          [
            input.ok ? "succeeded" : "failed",
            input.error,
            now,
            now,
            input.taskId,
          ]
        )
      })
    )
  }
)

export const renameBackupEffect = Effect.fn("backups.rename")(
  function* (input: { backupId: string; name: string }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const result = yield* database.execute(
      "backup_rename",
      `UPDATE ${databaseTable("backup")}
        SET name = ?, updated_at = ?
      WHERE id = ? AND status <> 'deleted'`,
      [input.name, now, input.backupId]
    )
    return result.affectedRows > 0
  }
)

export const updateBackupLimitsEffect = Effect.fn("backups.updateLimits")(
  function* (input: {
    admin: boolean
    quantityLimit: number | null
    relayId: string
    retentionDays: number | null
    sizeLimitBytes: number | null
    targetId: string
    targetKind: BackupTargetKind
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const prefix = input.admin ? "admin_" : ""
    const quantityColumn = `${prefix}quantity_limit`
    const sizeColumn = `${prefix}size_limit_bytes`
    const daysColumn = `${prefix}retention_days`
    yield* database.transaction("backup_limits_update", (transaction) =>
      Effect.gen(function* () {
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("backup_policy")}
        (relay_id, target_kind, target_id, exclude_patterns,
         ${quantityColumn}, ${sizeColumn}, ${daysColumn}, created_at,
         updated_at)
       VALUES (?, ?, ?, JSON_ARRAY(), ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         ${quantityColumn} = VALUES(${quantityColumn}),
         ${sizeColumn} = VALUES(${sizeColumn}),
         ${daysColumn} = VALUES(${daysColumn}),
         updated_at = VALUES(updated_at)`,
          [
            input.relayId,
            input.targetKind,
            input.targetId,
            input.quantityLimit,
            input.sizeLimitBytes,
            input.retentionDays,
            now,
            now,
          ]
        )
        // Turning backups off, or on, or capping their size decides what
        // the target's scheduled backups may do.
        yield* invalidateScheduleDeploymentsEffect(transaction, {
          relayId: input.relayId,
          target: { id: input.targetId, kind: input.targetKind },
        })
      })
    )
  }
)

export const getBackupPolicyEffect = Effect.fn("backups.getPolicy")(function* (
  relayId: string,
  targetKind: BackupTargetKind,
  targetId: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<BackupPolicyRow>(
    "backup_policy_get",
    `SELECT exclude_patterns, quantity_limit, size_limit_bytes,
            admin_quantity_limit, admin_size_limit_bytes,
            retention_days, admin_retention_days
       FROM ${databaseTable("backup_policy")}
      WHERE relay_id = ? AND target_kind = ? AND target_id = ?
      LIMIT 1`,
    [relayId, targetKind, targetId]
  )
  const policy = limits(rows[0])
  const inherited = yield* targetTagLimits(targetKind, targetId)
  return {
    ...policy,
    exclude: parseExcludes(rows[0]?.exclude_patterns ?? []),
    inherited,
    effective: resolveLimits(policy, inherited),
  }
})

// How many backups a target keeps against its quantity limit, counted and
// limited as a new backup's reservation is.
export const getBackupUsageEffect = Effect.fn("backups.getUsage")(function* (
  relayId: string,
  targetKind: BackupTargetKind,
  targetId: string
) {
  const database = yield* Database
  const [usageRows, policyRows, tags] = yield* Effect.all([
    database.queryRows<BackupUsageRow>(
      "backup_usage_get",
      `SELECT COUNT(*) AS quantity_used,
              SUM(backup.status = 'available') AS quantity_available
         FROM ${databaseTable("backup")} backup
        WHERE backup.relay_id = ?
          AND backup.target_kind = ?
          AND backup.target_id = ?
          AND backup.status IN ${COUNTED_BACKUP_STATUSES}`,
      [relayId, targetKind, targetId]
    ),
    database.queryRows<BackupPolicyRow>(
      "backup_usage_policy_get",
      `SELECT exclude_patterns, quantity_limit, size_limit_bytes,
              admin_quantity_limit, admin_size_limit_bytes,
            retention_days, admin_retention_days
         FROM ${databaseTable("backup_policy")}
        WHERE relay_id = ? AND target_kind = ? AND target_id = ?
        LIMIT 1`,
      [relayId, targetKind, targetId]
    ),
    targetTagLimits(targetKind, targetId),
  ])
  const policy = policyRows[0]
  return {
    // Finished backups that can be restored.
    quantityAvailable: safeDatabaseNumber(
      usageRows[0]?.quantity_available ?? 0,
      "available backup quantity"
    ),
    quantityLimit: admissionLimits(resolveLimits(limits(policy), tags))
      .quantityLimit,
    quantityUsed: safeDatabaseNumber(
      usageRows[0]?.quantity_used ?? 0,
      "backup quantity"
    ),
  }
})

export const updateBackupExcludesEffect = Effect.fn("backups.updateExcludes")(
  function* (input: {
    /** A platform administrator may, whatever the workspace's state. */
    byAdmin: boolean
    exclude: ReadonlyArray<string>
    relayId: string
    targetId: string
    targetKind: BackupTargetKind
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    yield* database.transaction("backup_excludes_update", (transaction) =>
      Effect.gen(function* () {
        // A read-only workspace still backs up, but what every later backup
        // takes is a change like any other.
        if (
          !input.byAdmin &&
          (yield* relayWorkspaceStatus(
            transaction.queryRows,
            input.relayId
          )) !== "active"
        ) {
          return yield* new StateConflictError({
            message:
              "This Relay's workspace is locked or read-only, so what its backups leave out can't change for now",
          })
        }
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("backup_policy")}
        (relay_id, target_kind, target_id, exclude_patterns, created_at,
         updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE exclude_patterns = VALUES(exclude_patterns),
         updated_at = VALUES(updated_at)`,
          [
            input.relayId,
            input.targetKind,
            input.targetId,
            JSON.stringify(input.exclude),
            now,
            now,
          ]
        )
      })
    )
  }
)

export function clampBackupExportTtlMs(ttlMs: number): number {
  if (!Number.isFinite(ttlMs)) return BACKUP_EXPORT_TTL_MIN_MS
  return Math.min(
    BACKUP_EXPORT_TTL_MAX_MS,
    Math.max(BACKUP_EXPORT_TTL_MIN_MS, Math.trunc(ttlMs))
  )
}

export function canReuseBackupExport(input: {
  remainingMs: number
  requestedTtlMs: number
  requireFullTtl: boolean
}): boolean {
  if (input.remainingMs <= 0) return false
  if (!input.requireFullTtl) return true
  // Completion-anchored expiry is almost always slightly under the requested
  // TTL, and Relay reuse already extends the staged zip. Accept remaining time
  // at or above the signed-URL floor instead of requiring a full TTL.
  return (
    input.remainingMs >=
    Math.min(input.requestedTtlMs, BACKUP_EXPORT_TTL_MIN_MS)
  )
}

export function backupReservation(input: {
  quantityLimit: number | null
  requestedMaxBytes: number | null
  sizeLimit: number | null
}): { maxBytes: number | null } {
  if (input.quantityLimit === 0 || input.sizeLimit === 0) {
    throw BackupLimitError.make({
      kind: input.quantityLimit === 0 ? "quantity" : "size",
      limit: 0,
      used: 0,
    })
  }
  return {
    maxBytes:
      input.requestedMaxBytes === null
        ? input.sizeLimit
        : input.sizeLimit === null
          ? input.requestedMaxBytes
          : Math.min(input.requestedMaxBytes, input.sizeLimit),
  }
}

export function shouldApplyRelayBackupTaskSnapshot(
  current: BackupTaskReconcileState,
  incoming: Pick<RelayBackupTaskReport, "bytesCompleted" | "status" | "updatedAt">
): boolean {
  if (
    isTerminalBackupTaskStatus(current.status) &&
    !isTerminalBackupTaskStatus(incoming.status)
  ) {
    return false
  }
  if (current.relayUpdatedAt === null) return true
  if (incoming.updatedAt !== current.relayUpdatedAt) {
    return incoming.updatedAt > current.relayUpdatedAt
  }
  if (incoming.status === current.status) {
    return incoming.bytesCompleted > current.bytesCompleted
  }
  return (
    backupTaskStatusOrder(incoming.status) >
    backupTaskStatusOrder(current.status)
  )
}

function isTerminalBackupTaskStatus(status: BackupTaskStatus): boolean {
  return status === "cancelled" || status === "failed" || status === "succeeded"
}

function backupTaskStatusOrder(status: BackupTaskStatus): number {
  switch (status) {
    case "queued":
      return 0
    case "running":
      return 1
    case "cancelled":
    case "failed":
    case "succeeded":
      return 2
  }
}

function deduplicateStorageIds(
  storageIds: ReadonlyArray<string | null>
): Array<string | null> {
  const seen = new Set<string>()
  return storageIds.filter((storageId) => {
    const key = storageId ?? "local"
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function dispatchArtifact(artifact: BackupArtifactRow): BackupDispatchArtifact {
  return {
    artifactId: artifact.id,
    objectKey: artifact.object_key,
    storageId: artifact.storage_id,
  }
}

function parseExcludes(value: unknown): Array<string> {
  const parsed = parseJsonArray(value)
  return parsed.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.length > 0 && entry.length <= 1_024
  )
}

function parseWarnings(value: unknown): Array<string> {
  return parseJsonArray(value).filter(
    (entry): entry is string => typeof entry === "string"
  )
}

function parseJsonArray(value: unknown): Array<unknown> {
  if (Array.isArray(value)) return value
  if (typeof value !== "string") return []
  const parsed = JSON.parse(value) as unknown
  return Array.isArray(parsed) ? parsed : []
}

function timestampIso(
  value: number | string | null,
  label: string
): string | null {
  return value === null
    ? null
    : new Date(safeDatabaseNumber(value, label)).toISOString()
}

function requiredTimestampIso(
  value: number | string | null,
  label: string
): string {
  const timestamp = timestampIso(value, label)
  if (timestamp === null) throw new Error(`${label} is missing`)
  return timestamp
}

const loadOrCreateBackupRepository = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    destinationObjectPrefix: string
    now: number
    relayId: string
    storageId: string | null
    targetId: string
    targetKind: string
  }
) {
  const storageKey = input.storageId ?? "local"
  const kept = (lock: "" | "FOR UPDATE") =>
    transaction.queryRows<
      {
        id: string
        object_prefix: string | null
        password_ciphertext: string
        storage_id: string | null
      } & RowDataPacket
    >(
      `SELECT id, password_ciphertext, storage_id, object_prefix
         FROM ${databaseTable("backup_repository")}
        WHERE relay_id = ? AND target_kind = ? AND target_id = ?
          AND storage_key = ?
        ${lock}`,
      [input.relayId, input.targetKind, input.targetId, storageKey]
    )
  // Looked for without a lock: where there is none yet, a locking read locks
  // the gap it would go in, and the first backups of two targets would each
  // wait for the other to let go before adding theirs.
  let [repository] = yield* kept("")
  if (!repository) {
    const id = randomUUID()
    yield* transaction.execute(
      `INSERT INTO ${databaseTable("backup_repository")}
        (id, relay_id, target_kind, target_id, storage_id, storage_key,
         object_prefix, password_ciphertext, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE id = id`,
      [
        id,
        input.relayId,
        input.targetKind,
        input.targetId,
        input.storageId,
        storageKey,
        input.storageId
          ? resticRepositoryObjectPrefix({
              installationId: kilnInstallationId(),
              objectPrefix: input.destinationObjectPrefix,
              relayId: input.relayId,
              repositoryId: id,
              targetId: input.targetId,
            })
          : null,
        yield* encryptRepositoryPassword(randomBytes(32).toString("base64url")),
        input.now,
      ]
    )
    // Its own, or one made since this transaction began reading.
    ;[repository] = yield* kept("FOR UPDATE")
    if (!repository) return yield* Effect.die("Repository was not created")
  }
  return {
    id: repository.id,
    objectPrefix: repository.object_prefix,
    password: yield* decryptRepositoryPassword(repository.password_ciphertext),
    storageId: repository.storage_id,
  }
})

const lockBackupStorageRows = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  storageIds: ReadonlyArray<string>
) {
  const ids = [...new Set(storageIds)].sort()
  const locked = new Map<string, BackupStorageKeyRow>()
  if (ids.length === 0) return locked
  const rows = yield* transaction.queryRows<BackupStorageKeyRow>(
    `SELECT id, object_prefix, owner_user_id, bucket, region, endpoint,
              enabled, deleting
         FROM ${databaseTable("backup_storage")}
        WHERE id IN (${ids.map(() => "?").join(", ")})
        ORDER BY id
        FOR UPDATE`,
    ids
  )
  for (const row of rows) locked.set(row.id, row)
  return locked
})

const refuseIfFinalDeletionInProgress = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    operation: string
    relayId: string
    targetId: string
    targetKind: BackupTargetKind
  }
) {
  if (input.targetKind === "platform") return
  const rows = yield* transaction.queryRows<RowDataPacket>(
    `SELECT id
       FROM ${databaseTable("resource_deletion")}
      WHERE relay_id = ?
        AND resource_kind = ? AND resource_id = ?
        AND (status IN ('pending', 'backing_up', 'deleting', 'cancelling')
          -- Its Relay began deleting it: what's left of it only goes.
          OR (relay_deleting_at IS NOT NULL AND status <> 'completed'))
      LIMIT 1
      FOR UPDATE`,
    [input.relayId, input.targetKind, input.targetId]
  )
  if (rows[0]) {
    return yield* BackupStorageError.make({
      code: "final_delete_in_progress",
      operation: input.operation,
      reason: "This resource is being permanently deleted",
    })
  }
})

function incrementalStorageLocationError(
  storage: BackupStorageKeyRow
): string | null {
  const parsedBucket = resticS3BucketSchema.safeParse(storage.bucket)
  if (!parsedBucket.success) {
    return incrementalStorageValidationError(
      parsedBucket.error.issues[0]?.message ?? "The bucket name is invalid"
    )
  }
  const parsedRegion = resticS3RegionSchema.safeParse(storage.region)
  if (!parsedRegion.success) {
    return incrementalStorageValidationError(
      parsedRegion.error.issues[0]?.message ?? "The region is invalid"
    )
  }
  if (!isSafeResticObjectPrefix(storage.object_prefix)) {
    return incrementalStorageValidationError(RESTIC_OBJECT_PREFIX_ERROR)
  }
  return null
}

function incrementalStorageValidationError(reason: string): string {
  return `This destination can't be used for incremental backups. ${reason}. Edit the destination and save it again.`
}

function encryptRepositoryPassword(password: string) {
  return Effect.try({
    try: () =>
      encryptWithKeyring(
        password,
        betterAuthSecrets(),
        RESTIC_REPOSITORY_PASSWORD_PURPOSE
      ),
    catch: (cause) =>
      CredentialError.make({
        operation: "encrypt_restic_repository_password",
        cause,
      }),
  })
}

function decryptRepositoryPassword(ciphertext: string) {
  return Effect.try({
    try: () =>
      decryptWithKeyring(
        ciphertext,
        betterAuthSecrets(),
        RESTIC_REPOSITORY_PASSWORD_PURPOSE
      ).plaintext,
    catch: (cause) =>
      CredentialError.make({
        operation: "decrypt_restic_repository_password",
        cause,
      }),
  })
}

interface LinkableBackupRow extends RowDataPacket {
  archive_id: string
  archive_target_id: string
  id: string
}

/**
 * Links a game server's full-archive backups to its copy, so they restore
 * there: each gets a record of the copy's own that shares the original's
 * stored archive. Archives in S3 link to a copy on any Relay; ones kept on
 * the old server's Relay only to a copy on that Relay, since they aren't
 * the copy's Relay's to keep. Incremental backups don't link: their
 * repository is the old server's. Returns how many backups were linked.
 */
export const linkInstanceBackupsEffect = Effect.fn("backups.link")(
  function* (input: {
    readonly from: { readonly instanceId: string; readonly relayId: string }
    readonly linkedBy: string
    readonly to: { readonly instanceId: string; readonly relayId: string }
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const sameRelay = input.from.relayId === input.to.relayId
    return yield* database.transaction("backup_link", (transaction) =>
      Effect.gen(function* () {
        // Skipping an archive the copy already links, so linking again, as
        // a migration resumed mid-step does, adds nothing.
        const backups = yield* transaction.queryRows<LinkableBackupRow>(
          `SELECT source.id,
                COALESCE(source.linked_from_backup_id, source.id) AS archive_id,
                COALESCE(source.linked_from_target_id, source.target_id)
                  AS archive_target_id
           FROM ${databaseTable("backup")} source
          WHERE source.relay_id = ? AND source.target_kind = 'instance'
            AND source.target_id = ?
            AND source.backup_mode = 'full' AND source.artifact_kind = 'archive'
            AND source.status = 'available'
            AND NOT EXISTS (
              SELECT 1 FROM ${databaseTable("backup")} linked
               WHERE linked.relay_id = ? AND linked.target_kind = 'instance'
                 AND linked.target_id = ?
                 AND linked.linked_from_backup_id
                   = COALESCE(source.linked_from_backup_id, source.id)
            )
          FOR UPDATE`,
          [
            input.from.relayId,
            input.from.instanceId,
            input.to.relayId,
            input.to.instanceId,
          ]
        )
        let linked = 0
        for (const backup of backups) {
          const artifacts = (yield* transaction.queryRows<BackupArtifactRow>(
            `SELECT artifact.id, artifact.backup_id, artifact.storage_id,
                  artifact.status, artifact.filename, artifact.object_key,
                  artifact.bytes, artifact.checksum_sha256, artifact.error,
                  artifact.error_code
             FROM ${databaseTable("backup_artifact")} artifact
            WHERE artifact.backup_id = ? AND artifact.status = 'available'
            ORDER BY ${backupCopyOrderSql}`,
            [backup.id]
          )).filter((artifact) => sameRelay || artifact.storage_id !== null)
          if (artifacts.length === 0) continue
          yield* insertLinkedBackup(transaction, {
            artifacts,
            backup,
            linkedBy: input.linkedBy,
            now,
            to: { relayId: input.to.relayId, targetId: input.to.instanceId },
          })
          linked += 1
        }
        return linked
      })
    )
  }
)

// A record of another resource's own, of a backup's stored copies.
const insertLinkedBackup = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    readonly artifacts: ReadonlyArray<BackupArtifactRow>
    readonly backup: LinkableBackupRow
    readonly linkedBy: string
    readonly now: number
    readonly to: { readonly relayId: string; readonly targetId: string }
  }
) {
  const { artifacts, backup, now, to } = input
  const primary = artifacts[0]
  if (!primary) return yield* Effect.die("A linked backup has no artifact")
  const id = randomUUID()
  yield* transaction.execute(
    `INSERT INTO ${databaseTable("backup")}
       (id, relay_id, target_kind, target_id, storage_id, artifact_kind,
        backup_mode, reason, status, name, filename, object_key, bytes,
        checksum_sha256, warnings, created_by, schedule_id, started_at,
        completed_at, created_at, updated_at, linked_from_backup_id,
        linked_from_target_id, repository_id, restic_snapshot_id)
     SELECT ?, ?, target_kind, ?, ?, artifact_kind, backup_mode, reason,
            'available', name, ?, ?, bytes, checksum_sha256, warnings,
            created_by, schedule_id, started_at, completed_at, created_at, ?,
            ?, ?, repository_id, restic_snapshot_id
       FROM ${databaseTable("backup")} WHERE id = ?`,
    [
      id,
      to.relayId,
      to.targetId,
      primary.storage_id,
      primary.filename,
      primary.object_key,
      now,
      backup.archive_id,
      backup.archive_target_id,
      backup.id,
    ]
  )
  for (const artifact of artifacts) {
    yield* transaction.execute(
      `INSERT INTO ${databaseTable("backup_artifact")}
         (id, backup_id, destination_key, storage_id, status, filename,
          object_key, bytes, checksum_sha256, completed_at, created_at,
          updated_at)
       SELECT ?, ?, destination_key, storage_id, 'available', filename,
              object_key, bytes, checksum_sha256, completed_at,
              created_at, ?
         FROM ${databaseTable("backup_artifact")} WHERE id = ?`,
      [randomUUID(), id, now, artifact.id]
    )
  }
  // The record lists by its latest task, so it gets the create task the
  // original finished with.
  yield* transaction.execute(
    `INSERT INTO ${databaseTable("backup_task")}
       (id, backup_id, task_kind, status, bytes_completed, bytes_total,
        requested_by, started_at, finished_at, created_at, updated_at)
     VALUES (?, ?, 'create', 'succeeded', 0, NULL, ?, ?, ?, ?, ?)`,
    [randomUUID(), id, input.linkedBy, now, now, now, now]
  )
  return id
})

/**
 * Links a backup kept in a bucket to a resource of its kind on another Relay,
 * which can then restore it, its own Relay there or not, and answers the
 * link: the one it already has, or a new one. A snapshot's is read through
 * its repository, the first Relay's (`backup-repository-access.server.ts`).
 */
export const linkBackupEffect = Effect.fn("backups.linkOne")(
  function* (input: {
    readonly backupId: string
    readonly linkedBy: string
    readonly to: { readonly relayId: string; readonly targetId: string }
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("backup_link_one", (transaction) =>
      Effect.gen(function* () {
        const [backup] = yield* transaction.queryRows<
          LinkableBackupRow & { target_kind: BackupTargetKind }
        >(
          `SELECT id, target_kind,
                  COALESCE(linked_from_backup_id, id) AS archive_id,
                  COALESCE(linked_from_target_id, target_id)
                    AS archive_target_id
             FROM ${databaseTable("backup")}
            WHERE id = ? AND status = 'available'
            FOR UPDATE`,
          [input.backupId]
        )
        const artifacts = backup
          ? yield* transaction.queryRows<BackupArtifactRow>(
              `SELECT artifact.id, artifact.backup_id, artifact.storage_id,
                      artifact.status, artifact.filename, artifact.object_key,
                      artifact.bytes, artifact.checksum_sha256,
                      artifact.error, artifact.error_code
                 FROM ${databaseTable("backup_artifact")} artifact
                WHERE artifact.backup_id = ?
                  AND artifact.status = 'available'
                  AND artifact.storage_id IS NOT NULL
                ORDER BY ${backupCopyOrderSql}`,
              [backup.id]
            )
          : []
        if (!backup || artifacts.length === 0) {
          return yield* BackupStorageError.make({
            code: "backup_unavailable",
            operation: "backup.link",
            reason:
              "Only a backup kept in a bucket can be restored on another Relay",
          })
        }
        const [linked] = yield* transaction.queryRows<
          RowDataPacket & { id: string }
        >(
          `SELECT id FROM ${databaseTable("backup")}
            WHERE relay_id = ? AND target_kind = ? AND target_id = ?
              AND linked_from_backup_id = ? AND status = 'available'
            LIMIT 1`,
          [
            input.to.relayId,
            backup.target_kind,
            input.to.targetId,
            backup.archive_id,
          ]
        )
        return linked
          ? linked.id
          : yield* insertLinkedBackup(transaction, {
              artifacts,
              backup,
              linkedBy: input.linkedBy,
              now,
              to: input.to,
            })
      })
    )
  }
)

/**
 * How many of a game server's backups would link to a copy on another
 * Relay, or on its own, and how many wouldn't.
 */
export const countLinkableInstanceBackupsEffect = Effect.fn(
  "backups.countLinkable"
)(function* (relayId: string, instanceId: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<
    RowDataPacket & {
      anywhere: number | string
      here: number | string
      total: number | string
    }
  >(
    "backup_count_linkable",
    `SELECT COUNT(*) AS total,
            SUM(backup.backup_mode = 'full'
                AND backup.artifact_kind = 'archive') AS here,
            SUM(backup.backup_mode = 'full'
                AND backup.artifact_kind = 'archive'
                AND EXISTS (
                  SELECT 1 FROM ${databaseTable("backup_artifact")} artifact
                   WHERE artifact.backup_id = backup.id
                     AND artifact.status = 'available'
                     AND artifact.storage_id IS NOT NULL
                )) AS anywhere
       FROM ${databaseTable("backup")} backup
      WHERE backup.relay_id = ? AND backup.target_kind = 'instance'
        AND backup.target_id = ? AND backup.status = 'available'`,
    [relayId, instanceId]
  )
  const row = rows[0]
  return {
    anywhere: Number(row?.anywhere ?? 0),
    here: Number(row?.here ?? 0),
    total: Number(row?.total ?? 0),
  }
})

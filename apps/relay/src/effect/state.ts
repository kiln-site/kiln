import { randomUUID } from "node:crypto"

import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node"
import type { z } from "zod"
import {
  Clock,
  Context,
  Effect,
  Layer,
  Predicate,
  Result,
  Schema,
} from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type {
  BackupFailureCode,
  BackupTaskInput,
  BackupTaskPhase,
  BackupTaskResult,
  DatabaseConnectionMember,
  DatabaseConnectionMemberKind,
  RelayBackupTask,
  RelayDesiredState,
  RelayInstanceLifecycleEvent,
  RelayInstanceRecovery,
  RelayInstancePendingPrimaryPort,
  RelayInstancePortProtocol,
  RelayInstanceWebRoute,
  RelayBrowserAuthorizationRevision,
  RelayDatabasePublic,
  ResourceType,
} from "@workspace/contracts"
import {
  BACKUP_EXPORT_TTL_MIN_MS,
  backupTargetSchema,
  backupTaskInputSchema,
  backupTaskResultSchema,
  isLegacyBackupDestinationId,
  migratedBackupDestinationId,
  migratedDeployActions,
  migratedFileActions,
  migratedLimitActions,
  migratedRouteActions,
  migratedPowerActions,
  migratedTerminalActions,
  migratedLogActions,
  omitBackupSecrets,
  relayBackupTaskSchema,
  relayAppSchema,
  relayCreateAppSchema,
  relayCreateDatabaseSchema,
  relayCreateInstanceSchema,
  relayInstanceSchema,
  relayManagedDatabaseSchema,
  resticSnapshotIdSchema,
  ResourceKind,
  type ResourceLimits,
  unlistedRelayAuditOperations,
} from "@workspace/contracts"

import { ProvisioningConflictError, RelayStateError } from "./errors.js"
import { sharedBackups, type ScheduledBackupInput } from "../backup-sharing.js"
import { BROWSER_AUTHORIZATION_FLOOR_RETENTION_MS } from "../browser-security.js"
import {
  makeRelayScheduleState,
  utcNextRunAt,
  type RelayScheduleState,
} from "./schedule-state.js"
import {
  makeRelayInstanceIdState,
  type RelayInstanceIdState,
} from "./instance-id-state.js"

export type RelayClientRole = "custom" | "full_access" | "read_only"

export interface RelayClientGrant {
  readonly actions: ReadonlyArray<string>
  readonly id: string
  readonly name: string
  readonly origins: ReadonlyArray<string>
  readonly publicKey: string
  readonly role: RelayClientRole
  readonly sourceCidrs: ReadonlyArray<string>
}

export interface RelayClientRecord extends RelayClientGrant {
  readonly createdAt: number
  readonly invitationId: string
  readonly lastAddress: string | null
  readonly lastSeenAt: number | null
}

export interface RelayInvitationInput {
  readonly actions: ReadonlyArray<string>
  // The only Hearth client that may pair with it, by key fingerprint, as a
  // join's invitation is; null for any holder of the token.
  readonly clientId?: string | null
  readonly createdAt: number
  readonly expiresAt: number
  readonly id: string
  readonly role: RelayClientRole
  readonly tokenHash: string
}

export interface RelayInvitation {
  readonly actions: ReadonlyArray<string>
  readonly clientId: string | null
  readonly createdAt: number
  readonly expiresAt: number
  readonly id: string
  readonly role: RelayClientRole
  readonly tokenHash: string
}

export interface PairRelayClientInput extends RelayClientGrant {
  readonly invitationId: string
  readonly pairedAt: number
}

export interface RelayAuditInput {
  readonly clientId: string | null
  readonly details: Readonly<Record<string, unknown>>
  readonly event: string
  readonly id: string
  readonly occurredAt: number
  readonly requestId: string | null
}

export interface RelayAuditRecord extends RelayAuditInput {}

export interface RelayBrowserAuthorityQuery {
  // The server whose revisions apply, or null for other kinds of resource.
  readonly instanceId: string | null
  readonly issuer: string
  readonly loginSessionId: string
  readonly subject: string
}

export interface RelayBrowserAuthority {
  readonly issuerGeneration: number
  readonly minimumRevision: number
}

export interface RelayBrowserAuthorizationResult {
  readonly issuerGeneration: number
  readonly items: ReadonlyArray<RelayBrowserAuthorizationRevision>
}

export type RelayBrowserFileReplayReservation = "full" | "replayed" | "reserved"

export interface RelayAuditQuery {
  /** Goes on after this record, or with no ID, from before this time. */
  readonly before?:
    | { readonly id: string | null; readonly occurredAt: number }
    | undefined
  readonly from?: number
  readonly gameServersOnly?: boolean
  readonly instanceIds?: ReadonlyArray<string>
  readonly limit: number
  readonly to?: number
}

// A game server's route, or an App's, whose owner is `app:<appId>`.
export interface RelayStoredWebRoute extends RelayInstanceWebRoute {
  readonly instanceId: string
}

/**
 * A member's connection to a database: a game server's, an App's (every
 * service of it), or another database's. Game servers name the Relay the
 * database is on; Apps and databases only connect to databases on theirs.
 */
export interface RelayStoredDatabaseConnection {
  readonly memberKind: DatabaseConnectionMemberKind
  readonly memberId: string
  readonly databaseId: string
  readonly relayId: string
}

export const DATABASE_CONNECTION_RECOVERY_KEY = "database_connections_recovered"

/** A resource frozen for its deletion, and the deletion that froze it. */
export interface RelayResourceFreezeRecord {
  readonly deletionId: string
  readonly id: string
  readonly kind: ResourceType | "volume"
}

/**
 * What freezing changed that letting it go puts back: the restart policies
 * of an App's containers, by container.
 */
export interface RelayResourceFreezeUndo {
  readonly restartPolicies?: Readonly<
    Record<
      string,
      { readonly maximumRetryCount: number; readonly name: string }
    >
  >
}

/** The resource a leftover container belonged to. */
export interface RelayDockerCleanupOwner {
  readonly id: string
  readonly kind: ResourceType
}

/** A container Docker wouldn't remove when Relay was done with it. */
export interface RelayDockerCleanupRecord {
  readonly containerId: string
  readonly owner: RelayDockerCleanupOwner | null
  /** Why it was being removed, for logs. */
  readonly reason: string
  /** Whether its anonymous volumes go with it. */
  readonly volumes: boolean
  /** Docker's latest refusal. */
  readonly error: string
  readonly failures: number
  readonly firstFailedAt: number
}

/** An image one of an App's deployments ran, kept to choose what to keep. */
export interface RelayAppDeploymentImage {
  readonly failed: number
  readonly appId: string
  readonly deploymentId: string
  readonly finishedAt: number
  readonly imageId: string
}

/**
 * An image one of Kiln's containers ran, and when Relay last saw one use
 * it: what makes an image Kiln's to remove once nothing has for a while.
 */
export interface RelayDockerImageRecord {
  readonly imageId: string
  /** Whose container ran it: `app:<id>`, `database:<id>`, `relay`, … */
  readonly owner: string
  readonly lastUsedAt: number
}

const OPERATION_JOURNAL_METADATA_KEY = "operation_journal_id"

export interface RelayStoredInstanceName {
  readonly instanceId: string
  readonly name: string
}

export interface RelayStoredVolumeName {
  readonly name: string
  readonly volumeId: string
}

/**
 * A Kiln volume an App's configuration mounts, deployed or not, as the
 * Hearth that keeps that configuration said.
 */
export interface RelayAppVolumeReference {
  readonly appId: string
  readonly clientId: string
  readonly volumeId: string
}

/**
 * That a Hearth has sent every App configuration it keeps for this Relay,
 * but for those it couldn't read, which it still owes, on one of its
 * control connections.
 */
export interface RelayVolumeReferenceImport {
  readonly clientId: string
  readonly connectionId: string
  readonly importedAt: number
  readonly unresolvedAppIds: ReadonlyArray<string>
}

/** Kinds of instance whose disk limit the Relay keeps here, not on Docker. */
export type RelayDiskLimitKind = "app" | "database"

/**
 * A database opened to the internet: its names and port, and whether its
 * root login is local only yet.
 */
export interface RelayStoredDatabasePublic {
  readonly databaseId: string
  readonly hostnames: ReadonlyArray<string>
  readonly port: number
  readonly rootLocal: boolean
}

export interface RelayStoredPendingPrimaryPort extends RelayInstancePendingPrimaryPort {
  readonly instanceId: string
}

export interface RelayStoredLifecycleSession {
  readonly events: Array<RelayInstanceLifecycleEvent>
  readonly instanceId: string
}

export type RelayProvisioningJobStatus =
  | "awaiting_claim"
  | "queued"
  | "running"
  | "failed"

// What each kind of instance provisions from, and what it shows until it
// exists: its create request and its placeholder.
const provisioningSchemas = {
  app: { input: relayCreateAppSchema, placeholder: relayAppSchema },
  database: {
    input: relayCreateDatabaseSchema,
    placeholder: relayManagedDatabaseSchema,
  },
  server: {
    input: relayCreateInstanceSchema,
    placeholder: relayInstanceSchema,
  },
}

export type RelayProvisioningKind = keyof typeof provisioningSchemas

/** A job to provision one instance, of one kind. */
export type RelayProvisioningJob<
  Kind extends RelayProvisioningKind = RelayProvisioningKind,
> = {
  readonly [K in Kind]: {
    readonly attempt: number
    readonly createdAt: number
    readonly error: string | null
    readonly idempotencyKey: string
    readonly input: z.infer<(typeof provisioningSchemas)[K]["input"]>
    /** The ID of the instance it provisions. */
    readonly instanceId: string
    readonly kind: K
    readonly placeholder: z.infer<
      (typeof provisioningSchemas)[K]["placeholder"]
    >
    readonly status: RelayProvisioningJobStatus
    readonly updatedAt: number
  }
}[Kind]

export type RelayRuntimeRecoveryPhase =
  | "idle"
  | "pending"
  | "restarting"
  | "monitoring"
  | "failed"

/**
 * A change Hearth sent under an `operationId`, kept to answer lookups. Only
 * its outcome is kept, never its reply, which can carry secrets.
 */
export interface RelayOperationRecord {
  readonly clientId: string
  readonly errorCode: string | null
  readonly errorMessage: string | null
  readonly finishedAt: number | null
  readonly operation: string
  readonly operationId: string
  readonly payloadSha256: string
  readonly retryable: boolean
  readonly startedAt: number
  readonly status: "failed" | "interrupted" | "running" | "succeeded"
}

export interface RelayRuntimeRecoveryRecord {
  readonly attempts: number
  readonly desiredState: RelayDesiredState
  readonly instanceId: string
  readonly lastExitAt: number | null
  readonly lastExitCode: number | null
  readonly lastOomKilled: boolean
  readonly lastReason: RelayInstanceRecovery["reason"] | null
  readonly lastRuntimeMs: number | null
  readonly lastStartedAt: string | null
  readonly nextAttemptAt: number | null
  readonly phase: RelayRuntimeRecoveryPhase
  readonly stopPending: boolean
  readonly updatedAt: number
}

const RelayClientRoleSchema = Schema.Literals([
  "custom",
  "full_access",
  "read_only",
])

const RelayClientRowSchema = Schema.Struct({
  actionsJson: Schema.String,
  createdAt: Schema.Number,
  id: Schema.String,
  invitationId: Schema.String,
  lastAddress: Schema.NullOr(Schema.String),
  lastSeenAt: Schema.NullOr(Schema.Number),
  name: Schema.String,
  originsJson: Schema.String,
  publicKey: Schema.String,
  role: RelayClientRoleSchema,
  sourceCidrsJson: Schema.String,
})

const RelayInvitationRowSchema = Schema.Struct({
  actionsJson: Schema.String,
  clientId: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  id: Schema.String,
  role: RelayClientRoleSchema,
  tokenHash: Schema.String,
})

const StringArraySchema = Schema.Array(Schema.String)

const RelayAuditDetailsSchema = Schema.Record(Schema.String, Schema.Unknown)

const RelayAuditRowSchema = Schema.Struct({
  clientId: Schema.NullOr(Schema.String),
  detailsJson: Schema.String,
  event: Schema.String,
  id: Schema.String,
  occurredAt: Schema.Number,
  requestId: Schema.NullOr(Schema.String),
})

const RelayWebRouteRowSchema = Schema.Struct({
  compress: Schema.Number,
  hostname: Schema.String,
  httpsRedirect: Schema.Number,
  id: Schema.String,
  instanceId: Schema.String,
  kilnFile: Schema.Number,
  name: Schema.String,
  path: Schema.String,
  redirectPermanent: Schema.Number,
  redirectPreservePath: Schema.Number,
  redirectTo: Schema.NullOr(Schema.String),
  service: Schema.NullOr(Schema.String),
  stripPrefix: Schema.Number,
  targetPort: Schema.NullOr(Schema.Number),
  www: Schema.Literals(["none", "redirect", "serve"]),
})

const RelayInstancePortProtocolSchema = Schema.Literals(["tcp", "udp", "both"])

const RelayPendingPrimaryPortRowSchema = Schema.Struct({
  instanceId: Schema.String,
  internalPort: Schema.Number,
  protocol: RelayInstancePortProtocolSchema,
})

const RelayInstanceLifecycleStateSchema = Schema.Literals([
  "started",
  "ready",
  "stopping",
  "stopped",
  "failed",
])

const RelayLifecycleEventRowSchema = Schema.Struct({
  instanceId: Schema.String,
  state: RelayInstanceLifecycleStateSchema,
  time: Schema.String,
})

const RelayDesiredStateSchema = Schema.Literals(["stopped", "running"])
const RelayRuntimeRecoveryPhaseSchema = Schema.Literals([
  "idle",
  "pending",
  "restarting",
  "monitoring",
  "failed",
])
const RelayRuntimeRecoveryReasonSchema = Schema.Literals([
  "clean_exit",
  "process_exit",
  "out_of_memory",
  "start_failed",
])
const RelayRuntimeRecoveryRowSchema = Schema.Struct({
  attempts: Schema.Number,
  desiredState: RelayDesiredStateSchema,
  instanceId: Schema.String,
  lastExitAt: Schema.NullOr(Schema.Number),
  lastExitCode: Schema.NullOr(Schema.Number),
  lastOomKilled: Schema.Number,
  lastReason: Schema.NullOr(RelayRuntimeRecoveryReasonSchema),
  lastRuntimeMs: Schema.NullOr(Schema.Number),
  lastStartedAt: Schema.NullOr(Schema.String),
  nextAttemptAt: Schema.NullOr(Schema.Number),
  phase: RelayRuntimeRecoveryPhaseSchema,
  stopPending: Schema.Number,
  updatedAt: Schema.Number,
})

const RelayBackupTaskKindSchema = Schema.Literals([
  "create",
  "restore",
  "delete",
  "export",
  "prune",
])
const RelayBackupTaskStatusSchema = Schema.Literals([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
])
const RelayBackupTaskPhaseSchema = Schema.Literals([
  "preparing",
  "collecting",
  "archiving",
  "dumping",
  "uploading",
  "finalizing",
])
export type ScheduledBackupPrune = {
  input: Extract<BackupTaskInput, { kind: "prune" }>
  /** Names the repository, so one queued prune covers it. */
  repositoryKey: string
}

const RelayBackupTaskRowSchema = Schema.Struct({
  backupId: Schema.String,
  bytesCompleted: Schema.Number,
  bytesTotal: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
  currentArtifactId: Schema.NullOr(Schema.String),
  currentPath: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  errorCode: Schema.NullOr(Schema.String),
  finishedAt: Schema.NullOr(Schema.Number),
  inputRefreshRequired: Schema.Number,
  inputJson: Schema.String,
  kind: RelayBackupTaskKindSchema,
  phase: Schema.NullOr(RelayBackupTaskPhaseSchema),
  resultJson: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.Number),
  status: RelayBackupTaskStatusSchema,
  taskId: Schema.String,
  updatedAt: Schema.Number,
})

const RelayProvisioningJobStatusSchema = Schema.Literals([
  "awaiting_claim",
  "queued",
  "running",
  "failed",
])
const RelayProvisioningJobRowSchema = Schema.Struct({
  attempt: Schema.Number,
  createdAt: Schema.Number,
  error: Schema.NullOr(Schema.String),
  idempotencyKey: Schema.String,
  inputJson: Schema.String,
  instanceId: Schema.String,
  kind: ResourceKind,
  placeholderJson: Schema.String,
  status: RelayProvisioningJobStatusSchema,
  updatedAt: Schema.Number,
})

export class RelayStateStore extends Context.Service<
  RelayStateStore,
  {
    readonly schedules: RelayScheduleState
    readonly instanceIds: RelayInstanceIdState
    readonly listDatabaseConnections: () => Effect.Effect<
      ReadonlyArray<RelayStoredDatabaseConnection>,
      RelayStateError
    >
    readonly listMemberDatabaseConnections: (
      member: DatabaseConnectionMember
    ) => Effect.Effect<
      ReadonlyArray<RelayStoredDatabaseConnection>,
      RelayStateError
    >
    readonly setDatabaseConnection: (
      connection: RelayStoredDatabaseConnection,
      connected: boolean
    ) => Effect.Effect<void, RelayStateError>
    /** Game servers' connections, recovered once from their containers. */
    readonly recoverDatabaseConnections: (
      connections: ReadonlyArray<RelayStoredDatabaseConnection>
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Adds the connections not saved yet, keeping those that are, and none
     * someone has connected or disconnected (`setDatabaseConnection`) since.
     */
    readonly importDatabaseConnections: (
      connections: ReadonlyArray<RelayStoredDatabaseConnection>
    ) => Effect.Effect<number, RelayStateError>
    readonly deleteMemberDatabaseConnections: (
      member: DatabaseConnectionMember
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Forgets a deleted database: every member's connection to it, and its
     * own connections to others.
     */
    readonly deleteDatabaseConnections: (
      relayId: string,
      databaseId: string
    ) => Effect.Effect<void, RelayStateError>
    readonly appendAudit: (
      input: RelayAuditInput
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Records a change as accepted, before it does anything. Returns the
     * record already kept under the same client and ID, if any, and records
     * nothing then.
     */
    readonly startOperation: (input: {
      readonly clientId: string
      readonly operation: string
      readonly operationId: string
      readonly payloadSha256: string
      readonly startedAt: number
    }) => Effect.Effect<RelayOperationRecord | null, RelayStateError>
    readonly finishOperation: (input: {
      readonly clientId: string
      readonly errorCode: string | null
      readonly errorMessage: string | null
      readonly finishedAt: number
      readonly operationId: string
      readonly retryable: boolean
      readonly status: "failed" | "succeeded"
    }) => Effect.Effect<void, RelayStateError>
    readonly getOperation: (
      clientId: string,
      operationId: string
    ) => Effect.Effect<RelayOperationRecord | null, RelayStateError>
    /** Marks changes a Relay restart cut off, which may or may not have applied. */
    readonly interruptRunningOperations: (
      now: number
    ) => Effect.Effect<void, RelayStateError>
    readonly pruneOperations: (
      finishedBefore: number
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Names this journal of changes, made once with the Relay's state. A
     * rebuilt state starts a new journal under a new ID, even for the same
     * Relay and Hearth, so Hearth can tell "never ran" from "forgotten".
     */
    readonly operationJournalId: () => Effect.Effect<string, RelayStateError>
    /** The paired Hearths holding this Relay paused. */
    readonly listPauseHolds: () => Effect.Effect<
      ReadonlyArray<string>,
      RelayStateError
    >
    readonly setPauseHold: (
      clientId: string,
      paused: boolean,
      now: number
    ) => Effect.Effect<void, RelayStateError>
    /** The resources frozen for their deletion. */
    readonly listResourceFreezes: () => Effect.Effect<
      ReadonlyArray<
        RelayResourceFreezeRecord & { readonly undo: RelayResourceFreezeUndo }
      >,
      RelayStateError
    >
    /** Records what freezing a resource changed, for letting it go. */
    readonly setResourceFreezeUndo: (
      freeze: RelayResourceFreezeRecord,
      undo: RelayResourceFreezeUndo
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Freezes a resource for a deletion, or confirms it already is. Returns
     * the deletion holding it, which is another one's when someone else
     * froze it first.
     */
    readonly freezeResource: (
      freeze: RelayResourceFreezeRecord,
      now: number
    ) => Effect.Effect<string, RelayStateError>
    /** Lets a resource go, if the deletion still holds it. */
    readonly unfreezeResource: (
      freeze: RelayResourceFreezeRecord
    ) => Effect.Effect<void, RelayStateError>
    /** Drops a deleted resource's freeze, whichever deletion held it. */
    readonly forgetResourceFreeze: (
      kind: RelayResourceFreezeRecord["kind"],
      id: string
    ) => Effect.Effect<void, RelayStateError>
    /** Keeps a container Docker wouldn't remove, counting each refusal. */
    readonly recordDockerCleanup: (
      input: Pick<
        RelayDockerCleanupRecord,
        "containerId" | "error" | "owner" | "reason" | "volumes"
      >,
      now: number
    ) => Effect.Effect<void, RelayStateError>
    readonly listDockerCleanups: () => Effect.Effect<
      ReadonlyArray<RelayDockerCleanupRecord>,
      RelayStateError
    >
    /** Forgets a leftover container once it's gone. */
    readonly forgetDockerCleanup: (
      containerId: string
    ) => Effect.Effect<void, RelayStateError>
    /** Records the images a deployment ran or built before failing. */
    readonly recordAppDeploymentImages: (
      input: Omit<RelayAppDeploymentImage, "imageId"> & {
        readonly imageIds: ReadonlyArray<string>
      }
    ) => Effect.Effect<void, RelayStateError>
    readonly listAppDeploymentImages: () => Effect.Effect<
      ReadonlyArray<RelayAppDeploymentImage>,
      RelayStateError
    >
    /** Notes that Kiln's containers use these images now. */
    readonly noteDockerImagesUsed: (
      images: ReadonlyArray<Omit<RelayDockerImageRecord, "lastUsedAt">>,
      now: number
    ) => Effect.Effect<void, RelayStateError>
    readonly listDockerImages: () => Effect.Effect<
      ReadonlyArray<RelayDockerImageRecord>,
      RelayStateError
    >
    readonly forgetDockerImage: (
      imageId: string
    ) => Effect.Effect<void, RelayStateError>
    /** Forgets deployments' images: these deployments, or all of the App's. */
    readonly forgetAppDeploymentImages: (
      appId: string,
      deploymentIds: ReadonlyArray<string> | null
    ) => Effect.Effect<void, RelayStateError>
    readonly createInvitation: (
      input: RelayInvitationInput
    ) => Effect.Effect<void, RelayStateError>
    readonly findActiveInvitation: (
      invitationId: string,
      now: number
    ) => Effect.Effect<RelayInvitation | null, RelayStateError>
    readonly findInvitationById: (
      invitationId: string
    ) => Effect.Effect<RelayInvitation | null, RelayStateError>
    readonly findClientByPublicKey: (
      publicKey: string
    ) => Effect.Effect<RelayClientRecord | null, RelayStateError>
    readonly findClientById: (
      clientId: string
    ) => Effect.Effect<RelayClientRecord | null, RelayStateError>
    readonly browserAuthority: (
      query: RelayBrowserAuthorityQuery
    ) => Effect.Effect<RelayBrowserAuthority, RelayStateError>
    readonly reviseBrowserAuthorization: (
      issuer: string,
      items: ReadonlyArray<RelayBrowserAuthorizationRevision>,
      minimumIssuerGeneration: number | undefined,
      now: number
    ) => Effect.Effect<RelayBrowserAuthorizationResult, RelayStateError>
    readonly reserveBrowserFileReplay: (input: {
      readonly capabilityId: string
      readonly expiresAt: number
      readonly maxEntries: number
      readonly nonce: string
      readonly now: number
    }) => Effect.Effect<RelayBrowserFileReplayReservation, RelayStateError>
    readonly getMetadata: (
      key: string
    ) => Effect.Effect<string | null, RelayStateError>
    readonly enqueueBackupTask: (
      input: BackupTaskInput,
      now: number
    ) => Effect.Effect<RelayBackupTask, RelayStateError>
    /**
     * Queues the backups one step of a schedule takes, all of them at once.
     * One already taken, or waiting to be, since the step was due is
     * answered in place of its own (`sharedBackups`).
     */
    readonly takeScheduledBackups: (
      inputs: ReadonlyArray<ScheduledBackupInput>,
      dueAt: number,
      now: number
    ) => Effect.Effect<ReadonlyArray<RelayBackupTask>, RelayStateError>
    readonly claimNextBackupTask: (
      now: number
    ) => Effect.Effect<RelayBackupTask | null, RelayStateError>
    /**
     * Puts back a claimed task that never started, as when a pause withdrew
     * it. `startedAt` stays, as it does over a restart: it is when a task may
     * first have begun, and so how old what it has already taken may be.
     */
    readonly returnBackupTask: (
      taskId: string,
      now: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly getBackupTask: (
      taskId: string
    ) => Effect.Effect<RelayBackupTask | null, RelayStateError>
    /**
     * Removes finished creates, deletes and prunes a week after they ended,
     * keeping the latest finished whatever their age.
     */
    readonly pruneBackupJournal: (
      now: number
    ) => Effect.Effect<void, RelayStateError>
    readonly backupTaskPage: (query: {
      readonly after: { readonly taskId: string; readonly updatedAt: number }
      readonly budgetBytes: number
      readonly taskIds: ReadonlyArray<string>
    }) => Effect.Effect<
      {
        readonly changed: ReadonlyArray<RelayBackupTask>
        readonly current: ReadonlyArray<RelayBackupTask>
        readonly next: {
          readonly taskId: string
          readonly updatedAt: number
        } | null
      },
      RelayStateError
    >
    readonly updateBackupTaskProgress: (
      taskId: string,
      bytesCompleted: number,
      bytesTotal: number | null,
      phase: BackupTaskPhase,
      currentPath: string | null,
      currentArtifactId: string | null,
      now: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly updateBackupTaskOperationProgress: (
      taskId: string,
      currentArtifactId: string | null,
      result: BackupTaskResult,
      now: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly cancelBackupTask: (
      taskId: string,
      now: number,
      reason?: string,
      errorCode?: BackupFailureCode | null,
      /** Cancel only a create of this backup, for this resource. */
      expected?: { backupId: string; target: BackupTaskInput["target"] }
    ) => Effect.Effect<boolean, RelayStateError>
    /**
     * Claims the queued backups of a stopped batch, which run in the stopped
     * window its first claimed backup opened, oldest first.
     */
    readonly claimBatchBackupTasks: (
      batchId: string,
      now: number
    ) => Effect.Effect<ReadonlyArray<RelayBackupTask>, RelayStateError>
    /**
     * Whether a batch has a database among its backups, finished or not:
     * what is left of one that does can't run as a stopped window of its
     * own beside the dump the first one took.
     */
    readonly batchHoldsDatabase: (
      batchId: string
    ) => Effect.Effect<boolean, RelayStateError>
    /**
     * Marks a restore that startup recovery finished as succeeded: one a
     * stop cut off while running, or one that failed while swapping its
     * files in, which recovery finished, saying so.
     */
    readonly completeRecoveredRestore: (
      taskId: string,
      now: number,
      /** Its warning, when it's not the one for finishing at startup. */
      warning?: string | null
    ) => Effect.Effect<boolean, RelayStateError>
    /**
     * Records a task's result. An optional `prune` is queued with it, in the
     * same transaction, unless one for the same repository is already
     * waiting.
     */
    readonly completeBackupTask: (
      taskId: string,
      result: BackupTaskResult,
      now: number,
      prune?: ScheduledBackupPrune
    ) => Effect.Effect<boolean, RelayStateError>
    /**
     * Queues a prune of a restic repository unless one is already waiting.
     * A prune waits while deletes are queued, so a batch of them shares
     * one; it keeps its place ahead of later creates and restores.
     */
    readonly scheduleBackupPrune: (
      prune: ScheduledBackupPrune,
      now: number
    ) => Effect.Effect<void, RelayStateError>
    readonly failBackupTask: (
      taskId: string,
      error: string,
      now: number,
      errorCode?: BackupFailureCode | null
    ) => Effect.Effect<boolean, RelayStateError>
    readonly requeueInterruptedBackupTasks: (
      now: number
    ) => Effect.Effect<number, RelayStateError>
    readonly enqueueProvisioningJob: (
      input: Omit<
        RelayProvisioningJob,
        "attempt" | "createdAt" | "error" | "status" | "updatedAt"
      >,
      now: number
    ) => Effect.Effect<
      RelayProvisioningJob,
      ProvisioningConflictError | RelayStateError
    >
    readonly claimProvisioningJob: (
      kind: RelayProvisioningKind,
      instanceId: string,
      now: number
    ) => Effect.Effect<RelayProvisioningJob | null, RelayStateError>
    /** Takes the oldest queued job. */
    readonly claimNextProvisioningJob: (
      now: number
    ) => Effect.Effect<RelayProvisioningJob | null, RelayStateError>
    readonly cancelProvisioningJob: (
      kind: RelayProvisioningKind,
      instanceId: string
    ) => Effect.Effect<boolean, RelayStateError>
    /**
     * Fails a job that hasn't started, so the worker never takes it, and
     * answers whether the job is failed now. A running job is left alone.
     */
    readonly withdrawProvisioningJob: (
      kind: RelayProvisioningKind,
      instanceId: string,
      error: string,
      placeholder: RelayProvisioningJob["placeholder"],
      now: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly failProvisioningJob: (
      instanceId: string,
      error: string,
      placeholder: RelayProvisioningJob["placeholder"],
      now: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly completeProvisioningJob: (
      instanceId: string
    ) => Effect.Effect<boolean, RelayStateError>
    readonly getProvisioningJob: (
      instanceId: string
    ) => Effect.Effect<RelayProvisioningJob | null, RelayStateError>
    readonly listProvisioningJobs: () => Effect.Effect<
      ReadonlyArray<RelayProvisioningJob>,
      RelayStateError
    >
    readonly updateProvisioningJobPlaceholder: (
      instanceId: string,
      placeholder: RelayProvisioningJob["placeholder"],
      now: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly requeueInterruptedProvisioningJobs: (
      now: number
    ) => Effect.Effect<number, RelayStateError>
    /** Puts back a claimed job that never started, without using an attempt. */
    readonly returnProvisioningJob: (
      instanceId: string,
      now: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly listClients: () => Effect.Effect<
      ReadonlyArray<RelayClientRecord>,
      RelayStateError
    >
    readonly listAudits: (
      query: RelayAuditQuery
    ) => Effect.Effect<ReadonlyArray<RelayAuditRecord>, RelayStateError>
    readonly listInvitations: (
      now: number
    ) => Effect.Effect<ReadonlyArray<RelayInvitation>, RelayStateError>
    readonly listInstanceNames: () => Effect.Effect<
      ReadonlyArray<RelayStoredInstanceName>,
      RelayStateError
    >
    readonly listVolumeNames: (
      volumeIds?: ReadonlyArray<string>
    ) => Effect.Effect<ReadonlyArray<RelayStoredVolumeName>, RelayStateError>
    /** Disk limits by instance ID; one without a row has no limit. */
    readonly listDiskLimits: (
      kind: RelayDiskLimitKind
    ) => Effect.Effect<ReadonlyMap<string, number>, RelayStateError>
    readonly setDiskLimit: (
      kind: RelayDiskLimitKind,
      id: string,
      bytes: number | null
    ) => Effect.Effect<void, RelayStateError>
    readonly listDatabasePublic: () => Effect.Effect<
      ReadonlyArray<RelayStoredDatabasePublic>,
      RelayStateError
    >
    /**
     * Opens a database at a name and port, keeping what it was given while
     * they stay the same, or closes it with null.
     */
    readonly setDatabasePublic: (
      databaseId: string,
      value: RelayDatabasePublic | null
    ) => Effect.Effect<void, RelayStateError>
    /** Records that an open database's root login is local only. */
    readonly markDatabaseRootLocal: (
      databaseId: string
    ) => Effect.Effect<void, RelayStateError>
    /** Game servers' limits saved until their next restart, by ID. */
    readonly listPendingLimits: () => Effect.Effect<
      ReadonlyMap<string, ResourceLimits>,
      RelayStateError
    >
    readonly setPendingLimits: (
      instanceId: string,
      limits: ResourceLimits | null
    ) => Effect.Effect<void, RelayStateError>
    readonly getRuntimeRecovery: (
      instanceId: string
    ) => Effect.Effect<RelayRuntimeRecoveryRecord | null, RelayStateError>
    readonly listRuntimeRecoveries: () => Effect.Effect<
      ReadonlyArray<RelayRuntimeRecoveryRecord>,
      RelayStateError
    >
    readonly getPendingPrimaryPort: (
      instanceId: string
    ) => Effect.Effect<RelayStoredPendingPrimaryPort | null, RelayStateError>
    readonly listPendingPrimaryPorts: () => Effect.Effect<
      ReadonlyArray<RelayStoredPendingPrimaryPort>,
      RelayStateError
    >
    readonly listLifecycleSessions: () => Effect.Effect<
      ReadonlyArray<RelayStoredLifecycleSession>,
      RelayStateError
    >
    readonly listInstanceRoutes: (
      instanceId: string
    ) => Effect.Effect<ReadonlyArray<RelayInstanceWebRoute>, RelayStateError>
    readonly listWebRoutes: () => Effect.Effect<
      ReadonlyArray<RelayStoredWebRoute>,
      RelayStateError
    >
    /**
     * Routes marked primary before Hearth kept primary addresses, until
     * Hearth takes them.
     */
    readonly listCarriedPrimaryRoutes: () => Effect.Effect<
      ReadonlyArray<{ readonly instanceId: string; readonly routeId: string }>,
      RelayStateError
    >
    readonly forgetCarriedPrimaryRoutes: (
      routeIds: ReadonlyArray<string>
    ) => Effect.Effect<void, RelayStateError>
    readonly pairClient: (
      input: PairRelayClientInput
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Puts back the Hearths a lost Relay trusted, as a platform backup
     * carried them, onto the new Relay that takes its identity. Putting them
     * back again changes nothing.
     */
    readonly restoreClients: (
      clients: ReadonlyArray<
        Omit<RelayClientRecord, "lastAddress" | "lastSeenAt">
      >
    ) => Effect.Effect<void, RelayStateError>
    readonly setClientOrigins: (
      clientId: string,
      origins: ReadonlyArray<string>
    ) => Effect.Effect<void, RelayStateError>
    readonly storageRevocations: () => Effect.Effect<
      ReadonlyArray<{ key: string; clientId: string }>,
      RelayStateError
    >
    readonly finishStorageRevocation: (
      key: string
    ) => Effect.Effect<void, RelayStateError>
    readonly revokeClient: (
      clientId: string,
      revokedAt: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly revokeInvitation: (
      invitationId: string,
      revokedAt: number
    ) => Effect.Effect<boolean, RelayStateError>
    readonly setMetadata: (
      key: string,
      value: string
    ) => Effect.Effect<void, RelayStateError>
    readonly setInstanceName: (
      instanceId: string,
      name: string
    ) => Effect.Effect<void, RelayStateError>
    readonly setVolumeName: (
      volumeId: string,
      name: string
    ) => Effect.Effect<void, RelayStateError>
    readonly setRuntimeRecovery: (
      recovery: RelayRuntimeRecoveryRecord
    ) => Effect.Effect<void, RelayStateError>
    readonly setLifecycleSession: (
      session: RelayStoredLifecycleSession
    ) => Effect.Effect<void, RelayStateError>
    readonly deleteRuntimeRecovery: (
      instanceId: string
    ) => Effect.Effect<void, RelayStateError>
    readonly deleteInstanceName: (
      instanceId: string
    ) => Effect.Effect<void, RelayStateError>
    readonly deleteVolumeName: (
      volumeId: string
    ) => Effect.Effect<void, RelayStateError>
    readonly listAppVolumeReferences: (
      appId?: string
    ) => Effect.Effect<ReadonlyArray<RelayAppVolumeReference>, RelayStateError>
    readonly listVolumeClients: () => Effect.Effect<
      ReadonlyArray<{ id: string; name: string }>,
      RelayStateError
    >
    readonly listVolumeReferenceImports: () => Effect.Effect<
      ReadonlyArray<RelayVolumeReferenceImport>,
      RelayStateError
    >
    /**
     * Replaces the volumes one App's configuration names, as one Hearth
     * keeps it. That Hearth read the configuration, so it no longer owes it.
     */
    readonly replaceAppVolumeReferences: (
      clientId: string,
      appId: string,
      volumeIds: ReadonlyArray<string>
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Replaces every App configuration's volumes one Hearth sent before
     * with these, and records that it sent them all but those it couldn't
     * read, together.
     */
    readonly importAppVolumeReferences: (
      clientId: string,
      connectionId: string,
      apps: ReadonlyArray<{
        readonly appId: string
        readonly volumeIds: ReadonlyArray<string>
      }>,
      unresolvedAppIds: ReadonlyArray<string>
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Forgets what one Hearth said a deleted App's configuration named, and
     * that it couldn't read it; other Hearths' keep theirs until they send
     * their configurations again.
     */
    readonly deleteAppVolumeReferences: (
      clientId: string,
      appId: string
    ) => Effect.Effect<void, RelayStateError>
    /**
     * Forgets that a Hearth has sent its Apps' configurations, so deletion
     * waits until it sends them again; what it named stays.
     */
    /**
     * Notes that a person changed an App's power: started, stopped,
     * restarted, deployed, or deleted it.
     */
    readonly bumpAppPowerRevision: (
      appId: string,
      now: number
    ) => Effect.Effect<void, RelayStateError>
    /** Each App's power revision; one never changed is 0, and left out. */
    readonly listAppPowerRevisions: (
      appIds: ReadonlyArray<string>
    ) => Effect.Effect<ReadonlyMap<string, number>, RelayStateError>
    readonly holdVolumeReferenceImport: (
      clientId: string
    ) => Effect.Effect<void, RelayStateError>
    readonly deletePendingPrimaryPort: (
      instanceId: string
    ) => Effect.Effect<void, RelayStateError>
    readonly deleteLifecycleSession: (
      instanceId: string
    ) => Effect.Effect<void, RelayStateError>
    readonly setPendingPrimaryPort: (
      instanceId: string,
      port: {
        readonly internalPort: number
        readonly protocol: RelayInstancePortProtocol
      }
    ) => Effect.Effect<void, RelayStateError>
    readonly replaceInstanceRoutes: (
      instanceId: string,
      routes: ReadonlyArray<RelayInstanceWebRoute>
    ) => Effect.Effect<void, RelayStateError>
    readonly touchClient: (
      clientId: string,
      seenAt: number,
      address: string | null
    ) => Effect.Effect<void, RelayStateError>
    readonly updateClient: (input: {
      readonly actions: ReadonlyArray<string>
      readonly clientId: string
      readonly name: string
      readonly role: RelayClientRole
      readonly sourceCidrs: ReadonlyArray<string>
    }) => Effect.Effect<boolean, RelayStateError>
  }
>()("kiln/RelayStateStore") {}

const migrations = SqliteMigrator.fromRecord({
  "1_initial_schema": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_metadata (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE TABLE relay_clients (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        public_key TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('full_access', 'read_only', 'custom')),
        actions_json TEXT NOT NULL,
        origins_json TEXT NOT NULL,
        source_cidrs_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        last_address TEXT,
        invitation_id TEXT NOT NULL,
        revoked_reason TEXT,
        revoked_at INTEGER
      ) STRICT
    `
    yield* sql`
      CREATE TABLE relay_invitations (
        id TEXT PRIMARY KEY NOT NULL,
        token_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('full_access', 'read_only', 'custom')),
        actions_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        revoked_at INTEGER
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_invitations_active
      ON relay_invitations (token_hash, expires_at)
      WHERE consumed_at IS NULL
    `
    yield* sql`
      CREATE TABLE relay_audit (
        id TEXT PRIMARY KEY NOT NULL,
        event TEXT NOT NULL,
        client_id TEXT,
        request_id TEXT,
        details_json TEXT NOT NULL,
        occurred_at INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_audit_occurred_at
      ON relay_audit (occurred_at DESC)
    `
    yield* sql`
      CREATE TABLE relay_web_routes (
        id TEXT PRIMARY KEY NOT NULL,
        instance_id TEXT NOT NULL,
        hostname TEXT NOT NULL,
        path TEXT NOT NULL DEFAULT '',
        strip_prefix INTEGER NOT NULL CHECK (strip_prefix IN (0, 1)),
        target_port INTEGER NOT NULL CHECK (target_port BETWEEN 1 AND 65535),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (hostname, path)
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_web_routes_instance
      ON relay_web_routes (instance_id)
    `
    // Display names are labels, not identifiers. Multiple servers may
    // intentionally use the same name.
    yield* sql`
      CREATE TABLE relay_instance_names (
        instance_id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `
  }),
  "2_pending_primary_ports": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_pending_primary_ports (
        instance_id TEXT PRIMARY KEY NOT NULL,
        internal_port INTEGER NOT NULL
          CHECK (internal_port BETWEEN 1 AND 65535),
        protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp', 'both')),
        updated_at INTEGER NOT NULL
      ) STRICT
    `
  }),
  "3_web_route_names": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      ALTER TABLE relay_web_routes
      ADD COLUMN name TEXT NOT NULL DEFAULT 'Web Route'
    `
    yield* sql`
      UPDATE relay_web_routes
      SET name = substr(hostname, 1, 32)
    `
  }),
  "4_runtime_recovery": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_runtime_recovery (
        instance_id TEXT PRIMARY KEY NOT NULL,
        desired_state TEXT NOT NULL
          CHECK (desired_state IN ('stopped', 'running')),
        phase TEXT NOT NULL
          CHECK (phase IN ('idle', 'pending', 'restarting', 'monitoring', 'failed')),
        attempts INTEGER NOT NULL CHECK (attempts >= 0),
        next_attempt_at INTEGER,
        last_started_at TEXT,
        last_exit_code INTEGER,
        last_exit_at INTEGER,
        last_oom_killed INTEGER NOT NULL
          CHECK (last_oom_killed IN (0, 1)),
        last_reason TEXT
          CHECK (last_reason IS NULL OR last_reason IN ('clean_exit', 'process_exit', 'out_of_memory', 'start_failed')),
        last_runtime_ms INTEGER CHECK (last_runtime_ms IS NULL OR last_runtime_ms >= 0),
        updated_at INTEGER NOT NULL
      ) STRICT
    `
  }),
  "5_runtime_recovery_stop_pending": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      ALTER TABLE relay_runtime_recovery
      ADD COLUMN stop_pending INTEGER NOT NULL DEFAULT 0
        CHECK (stop_pending IN (0, 1))
    `
  }),
  "6_backup_tasks": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_backup_tasks (
        task_id TEXT PRIMARY KEY NOT NULL,
        backup_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('create', 'restore', 'delete')),
        status TEXT NOT NULL
          CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
        input_json TEXT NOT NULL,
        result_json TEXT,
        bytes_completed INTEGER NOT NULL DEFAULT 0
          CHECK (bytes_completed >= 0),
        bytes_total INTEGER CHECK (bytes_total IS NULL OR bytes_total >= 0),
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_backup_tasks_queue
      ON relay_backup_tasks (status, created_at, task_id)
    `
    yield* sql`
      CREATE INDEX relay_backup_tasks_updated
      ON relay_backup_tasks (updated_at, task_id)
    `
  }),
  "7_backup_task_input_refresh": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      ALTER TABLE relay_backup_tasks
      ADD COLUMN input_refresh_required INTEGER NOT NULL DEFAULT 0
        CHECK (input_refresh_required IN (0, 1))
    `
  }),
  "8_backup_task_progress_context": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      ALTER TABLE relay_backup_tasks
      ADD COLUMN phase TEXT
        CHECK (phase IS NULL OR phase IN (
          'preparing', 'collecting', 'archiving', 'dumping', 'uploading',
          'finalizing'
        ))
    `
    yield* sql`
      ALTER TABLE relay_backup_tasks
      ADD COLUMN current_path TEXT
    `
  }),
  "9_backup_task_current_artifact": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      ALTER TABLE relay_backup_tasks
      ADD COLUMN current_artifact_id TEXT
    `
  }),
  "10_backup_task_kinds_export_prune": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_backup_tasks_next (
        task_id TEXT PRIMARY KEY NOT NULL,
        backup_id TEXT NOT NULL,
        kind TEXT NOT NULL
          CHECK (kind IN ('create', 'restore', 'delete', 'export', 'prune')),
        status TEXT NOT NULL
          CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
        input_json TEXT NOT NULL,
        result_json TEXT,
        bytes_completed INTEGER NOT NULL DEFAULT 0
          CHECK (bytes_completed >= 0),
        bytes_total INTEGER CHECK (bytes_total IS NULL OR bytes_total >= 0),
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL,
        input_refresh_required INTEGER NOT NULL DEFAULT 0
          CHECK (input_refresh_required IN (0, 1)),
        phase TEXT
          CHECK (phase IS NULL OR phase IN (
            'preparing', 'collecting', 'archiving', 'dumping', 'uploading',
            'finalizing'
          )),
        current_path TEXT,
        current_artifact_id TEXT
      ) STRICT
    `
    yield* sql`
      INSERT INTO relay_backup_tasks_next (
        task_id, backup_id, kind, status, input_json, result_json,
        bytes_completed, bytes_total, error, created_at, started_at,
        finished_at, updated_at, input_refresh_required, phase, current_path,
        current_artifact_id
      )
      SELECT
        task_id, backup_id, kind, status, input_json, result_json,
        bytes_completed, bytes_total, error, created_at, started_at,
        finished_at, updated_at, input_refresh_required, phase, current_path,
        current_artifact_id
      FROM relay_backup_tasks
    `
    yield* sql`DROP TABLE relay_backup_tasks`
    yield* sql`
      ALTER TABLE relay_backup_tasks_next RENAME TO relay_backup_tasks
    `
    yield* sql`
      CREATE INDEX relay_backup_tasks_queue
      ON relay_backup_tasks (status, created_at, task_id)
    `
    yield* sql`
      CREATE INDEX relay_backup_tasks_updated
      ON relay_backup_tasks (updated_at, task_id)
    `
  }),
  "11_instance_provisioning_jobs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_instance_provisioning_jobs (
        instance_id TEXT PRIMARY KEY NOT NULL,
        idempotency_key TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('awaiting_claim', 'queued', 'running', 'failed')),
        input_json TEXT NOT NULL,
        placeholder_json TEXT NOT NULL,
        error TEXT,
        attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_instance_provisioning_queue
      ON relay_instance_provisioning_jobs (status, created_at, instance_id)
    `
  }),
  "12_instance_ready_sessions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_instance_ready_sessions (
        instance_id TEXT PRIMARY KEY NOT NULL,
        started_at TEXT NOT NULL,
        ready_at TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `
  }),
  "13_instance_lifecycle_sessions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_instance_lifecycle_events (
        instance_id TEXT NOT NULL,
        state TEXT NOT NULL
          CHECK (state IN ('started', 'ready', 'stopping', 'stopped', 'failed')),
        time TEXT NOT NULL,
        PRIMARY KEY (instance_id, state)
      ) STRICT
    `
    yield* sql`
      INSERT INTO relay_instance_lifecycle_events (instance_id, state, time)
      SELECT instance_id, 'started', started_at
      FROM relay_instance_ready_sessions
    `
    yield* sql`
      INSERT INTO relay_instance_lifecycle_events (instance_id, state, time)
      SELECT instance_id, 'ready', ready_at
      FROM relay_instance_ready_sessions
    `
    yield* sql`DROP TABLE relay_instance_ready_sessions`
  }),
  "14_browser_authorization": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_browser_issuer_generations (
        issuer TEXT PRIMARY KEY NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        updated_at INTEGER NOT NULL
      ) STRICT
    `
    yield* sql`
      CREATE TABLE relay_browser_authorization_floors (
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        scope_kind TEXT NOT NULL
          CHECK (scope_kind IN ('subject_relay', 'instance', 'login_session')),
        scope_id TEXT NOT NULL,
        minimum_revision INTEGER NOT NULL CHECK (minimum_revision >= 0),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (issuer, subject, scope_kind, scope_id)
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_browser_authorization_floors_updated
      ON relay_browser_authorization_floors (updated_at)
    `
    yield* sql`
      CREATE TABLE relay_browser_file_replays (
        capability_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (capability_id, nonce)
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_browser_file_replays_expiry
      ON relay_browser_file_replays (expires_at)
    `
  }),
  "15_database_connections": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_database_connections (
        instance_id TEXT NOT NULL,
        database_id TEXT NOT NULL,
        relay_id TEXT NOT NULL,
        PRIMARY KEY (instance_id, database_id)
      ) STRICT
    `
    yield* sql`
      CREATE INDEX relay_database_connections_target
      ON relay_database_connections (relay_id, database_id)
    `
  }),
  "16_granular_file_mutation_actions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Before action-specific dispatch, write admitted delete and rename through
    // the shared mutation endpoint. Snapshot those rights once; new policies stay granular.
    yield* sql`
      UPDATE relay_clients
         SET actions_json = json_insert(actions_json, '$[#]', 'instance.files.delete')
       WHERE role = 'custom'
         AND EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.write')
         AND NOT EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.delete')
    `
    yield* sql`
      UPDATE relay_clients
         SET actions_json = json_insert(actions_json, '$[#]', 'instance.files.rename')
       WHERE role = 'custom'
         AND EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.write')
         AND NOT EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.rename')
    `
    yield* sql`
      UPDATE relay_invitations
         SET actions_json = json_insert(actions_json, '$[#]', 'instance.files.delete')
       WHERE role = 'custom'
         AND EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.write')
         AND NOT EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.delete')
    `
    yield* sql`
      UPDATE relay_invitations
         SET actions_json = json_insert(actions_json, '$[#]', 'instance.files.rename')
       WHERE role = 'custom'
         AND EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.write')
         AND NOT EXISTS (SELECT 1 FROM json_each(actions_json) WHERE value = 'instance.files.rename')
    `
  }),
  // App routes reach one of the app's services.
  "17_web_route_services": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info('relay_web_routes')
    `
    if (columns.some((column) => column.name === "service")) return
    yield* sql`
      ALTER TABLE relay_web_routes ADD COLUMN service TEXT
    `
  }),
  "18_schedule_state": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE relay_schedules (
      schedule_id TEXT PRIMARY KEY NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      next_run_at INTEGER,
      definition_json TEXT NOT NULL
    ) STRICT`
    yield* sql`CREATE INDEX relay_schedules_due ON relay_schedules (next_run_at, schedule_id)
      WHERE enabled = 1 AND next_run_at IS NOT NULL`
    yield* sql`CREATE TABLE relay_schedule_tombstones (
      schedule_id TEXT PRIMARY KEY NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0)
    ) STRICT`
    yield* sql`CREATE TABLE relay_schedule_runs (
      run_id TEXT PRIMARY KEY NOT NULL,
      schedule_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      scheduled_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'noop', 'interrupted', 'missed')),
      sequence_attempts_json TEXT NOT NULL,
      target_runs_json TEXT NOT NULL,
      UNIQUE (schedule_id, scheduled_at)
    ) STRICT`
    yield* sql`CREATE INDEX relay_schedule_runs_history ON relay_schedule_runs (finished_at DESC, run_id DESC)
      WHERE status <> 'running'`
    yield* sql`CREATE INDEX relay_schedule_runs_unfinished ON relay_schedule_runs (run_id) WHERE status = 'running'`
  }),
  "19_operations": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE relay_operations (
      client_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
      error_code TEXT,
      error_message TEXT,
      retryable INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      PRIMARY KEY (client_id, operation_id)
    ) STRICT`
    yield* sql`CREATE INDEX relay_operations_started ON relay_operations (started_at)`
  }),
  "20_pause_holds": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE relay_pause_holds (
      client_id TEXT PRIMARY KEY NOT NULL,
      paused_at INTEGER NOT NULL
    ) STRICT`
  }),
  // Docker can't change a container's labels, so the disk limits of
  // instances whose limits change in place live here.
  "21_disk_limits": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE relay_disk_limits (
      kind TEXT NOT NULL CHECK (kind IN ('app', 'database')),
      resource_id TEXT NOT NULL,
      disk_bytes INTEGER NOT NULL CHECK (disk_bytes > 0),
      PRIMARY KEY (kind, resource_id)
    ) STRICT`
  }),
  // Jobs provision any kind of instance; those before kinds are game
  // servers'.
  "22_provisioning_job_kinds": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info('relay_instance_provisioning_jobs')
    `
    if (columns.some((column) => column.name === "kind")) return
    yield* sql`
      ALTER TABLE relay_instance_provisioning_jobs
      ADD COLUMN kind TEXT NOT NULL DEFAULT 'server'
        CHECK (kind IN ('server', 'database', 'app'))
    `
  }),
  // Docker can't rename a volume or change its labels, so the names its
  // volumes are shown by live here.
  "23_volume_names": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE relay_volume_names (
      volume_id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT`
  }),
  // Why a backup task failed, when the Relay can tell; see
  // `backupFailureCodes`.
  "24_backup_task_error_codes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{
      name: string
    }>`PRAGMA table_info(relay_backup_tasks)`
    if (columns.some((column) => column.name === "error_code")) return
    yield* sql`ALTER TABLE relay_backup_tasks ADD COLUMN error_code TEXT`
  }),
  // The repository a queued prune covers, so deletes share one.
  "25_backup_task_maintenance_key": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{
      name: string
    }>`PRAGMA table_info(relay_backup_tasks)`
    if (columns.some((column) => column.name === "maintenance_key")) return
    yield* sql`ALTER TABLE relay_backup_tasks ADD COLUMN maintenance_key TEXT`
  }),
  // The Hearth client a join's invitation is for.
  "26_invitation_client": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{
      name: string
    }>`PRAGMA table_info(relay_invitations)`
    if (columns.some((column) => column.name === "client_id")) return
    yield* sql`ALTER TABLE relay_invitations ADD COLUMN client_id TEXT`
  }),
  // Routes take a www counterpart, plain HTTP, a primary flag, and a
  // redirect, which has no port.
  "27_web_route_options": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE relay_web_routes_next (
        id TEXT PRIMARY KEY NOT NULL,
        instance_id TEXT NOT NULL,
        hostname TEXT NOT NULL,
        path TEXT NOT NULL DEFAULT '',
        strip_prefix INTEGER NOT NULL CHECK (strip_prefix IN (0, 1)),
        target_port INTEGER
          CHECK (target_port IS NULL OR target_port BETWEEN 1 AND 65535),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        service TEXT,
        www TEXT NOT NULL DEFAULT 'none'
          CHECK (www IN ('none', 'redirect', 'serve')),
        https_redirect INTEGER NOT NULL DEFAULT 1
          CHECK (https_redirect IN (0, 1)),
        is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
        redirect_to TEXT,
        redirect_permanent INTEGER NOT NULL DEFAULT 1
          CHECK (redirect_permanent IN (0, 1)),
        redirect_preserve_path INTEGER NOT NULL DEFAULT 1
          CHECK (redirect_preserve_path IN (0, 1)),
        CHECK ((redirect_to IS NULL) <> (target_port IS NULL)),
        UNIQUE (hostname, path)
      ) STRICT
    `
    yield* sql`
      INSERT INTO relay_web_routes_next (
        id, instance_id, hostname, path, strip_prefix, target_port,
        created_at, updated_at, name, service
      )
      SELECT
        id, instance_id, hostname, path, strip_prefix, target_port,
        created_at, updated_at, name, service
      FROM relay_web_routes
    `
    yield* sql`DROP TABLE relay_web_routes`
    yield* sql`ALTER TABLE relay_web_routes_next RENAME TO relay_web_routes`
    yield* sql`
      CREATE INDEX relay_web_routes_instance
      ON relay_web_routes (instance_id)
    `
  }),
  // Connections name their member by kind: game servers, whose connections
  // these all were, Apps, and databases. Choices remember every pair someone
  // connected or disconnected, so a handover of Apps' old connections from
  // a Hearth never overrules one.
  "28_database_connection_members": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE IF NOT EXISTS relay_database_connection_choices (
        member_kind TEXT NOT NULL
          CHECK (member_kind IN ('instance', 'app', 'database')),
        member_id TEXT NOT NULL,
        database_id TEXT NOT NULL,
        PRIMARY KEY (member_kind, member_id, database_id)
      ) STRICT
    `
    const columns = yield* sql<{
      name: string
    }>`PRAGMA table_info(relay_database_connections)`
    if (columns.some((column) => column.name === "member_kind")) return
    yield* sql`
      CREATE TABLE relay_database_connections_next (
        member_kind TEXT NOT NULL
          CHECK (member_kind IN ('instance', 'app', 'database')),
        member_id TEXT NOT NULL,
        database_id TEXT NOT NULL,
        relay_id TEXT NOT NULL,
        PRIMARY KEY (member_kind, member_id, database_id),
        CHECK (member_kind <> 'database' OR member_id <> database_id)
      ) STRICT
    `
    yield* sql`
      INSERT INTO relay_database_connections_next (
        member_kind, member_id, database_id, relay_id
      )
      SELECT 'instance', instance_id, database_id, relay_id
      FROM relay_database_connections
    `
    yield* sql`DROP TABLE relay_database_connections`
    yield* sql`
      ALTER TABLE relay_database_connections_next
      RENAME TO relay_database_connections
    `
    yield* sql`
      CREATE INDEX relay_database_connections_target
      ON relay_database_connections (relay_id, database_id)
    `
  }),
  // The Kiln volumes each App's configuration mounts, which the Hearth that
  // keeps it says, so the Relay can refuse to delete one an App would mount
  // when it next deploys; and which paired Hearths have sent all of theirs.
  // Relays from before start empty and wait for each Hearth to send them.
  "29_app_volume_references": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_app_volume_references (
      client_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      volume_id TEXT NOT NULL,
      PRIMARY KEY (client_id, app_id, volume_id)
    ) STRICT`
    yield* sql`CREATE TABLE IF NOT EXISTS relay_volume_reference_imports (
      client_id TEXT PRIMARY KEY NOT NULL,
      connection_id TEXT NOT NULL,
      imported_at INTEGER NOT NULL,
      unresolved_json TEXT NOT NULL DEFAULT '[]'
    ) STRICT`
    yield* sql`
      CREATE INDEX IF NOT EXISTS relay_app_volume_references_volume
      ON relay_app_volume_references (volume_id)
    `
  }),
  // How many times a person has changed each App's power, so a start a
  // stopped backup owes from before isn't made over a later choice.
  "30_app_power_revisions": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_app_power_revisions (
      app_id TEXT PRIMARY KEY NOT NULL,
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT`
  }),
  // Resources being deleted, so a restart keeps refusing work on them.
  "31_resource_freezes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_resource_freezes (
      kind TEXT NOT NULL CHECK (kind IN ('app', 'database', 'instance')),
      resource_id TEXT NOT NULL,
      deletion_id TEXT NOT NULL,
      frozen_at INTEGER NOT NULL,
      undo TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (kind, resource_id)
    ) STRICT`
  }),
  // Kiln volumes are frozen for their deletion too. The table is rebuilt to
  // take the kind, keeping its rows; one that already takes it is left be.
  "32_resource_freeze_volumes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [table] = yield* sql<{ sql: string }>`
      SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'relay_resource_freezes'
    `
    if (table?.sql.includes("'volume'")) return
    yield* sql`DROP TABLE IF EXISTS relay_resource_freezes_next`
    yield* sql`CREATE TABLE relay_resource_freezes_next (
      kind TEXT NOT NULL
        CHECK (kind IN ('app', 'database', 'instance', 'volume')),
      resource_id TEXT NOT NULL,
      deletion_id TEXT NOT NULL,
      frozen_at INTEGER NOT NULL,
      undo TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (kind, resource_id)
    ) STRICT`
    yield* sql`
      INSERT INTO relay_resource_freezes_next
        (kind, resource_id, deletion_id, frozen_at, undo)
      SELECT kind, resource_id, deletion_id, frozen_at, undo
      FROM relay_resource_freezes
    `
    yield* sql`DROP TABLE relay_resource_freezes`
    yield* sql`
      ALTER TABLE relay_resource_freezes_next
      RENAME TO relay_resource_freezes
    `
  }),
  // Containers Relay was done with that Docker wouldn't remove, tried again
  // until they're gone, so a failed removal doesn't leave one forever.
  "33_docker_cleanups": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_docker_cleanups (
      container_id TEXT PRIMARY KEY NOT NULL,
      owner_kind TEXT CHECK (owner_kind IN ('app', 'database', 'instance')),
      owner_id TEXT,
      reason TEXT NOT NULL,
      volumes INTEGER NOT NULL,
      error TEXT NOT NULL,
      failures INTEGER NOT NULL,
      first_failed_at INTEGER NOT NULL
    ) STRICT`
  }),
  // The images each App's successful deployments ran, so the newest few
  // deployments keep theirs and older ones' are removed.
  "34_app_deployment_images": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_app_deployment_images (
      app_id TEXT NOT NULL,
      deployment_id TEXT NOT NULL,
      image_id TEXT NOT NULL,
      finished_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, deployment_id, image_id)
    ) STRICT`
  }),
  // The images Kiln's containers ran, and when one last did, so an image
  // nothing has used for a day is removed, and no image Kiln never ran.
  "35_docker_images": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_docker_images (
      image_id TEXT PRIMARY KEY NOT NULL,
      owner TEXT NOT NULL,
      last_used_at INTEGER NOT NULL
    ) STRICT`
  }),
  // A game server's limits are part of its container, so ones saved while
  // it's running wait here for its next restart.
  "36_pending_limits": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE relay_pending_limits (
      instance_id TEXT PRIMARY KEY NOT NULL,
      cpu_millis INTEGER,
      disk_bytes INTEGER,
      memory_bytes INTEGER
    ) STRICT`
  }),
  // A create is refused once its backup has a delete, which each enqueue
  // looks up by backup.
  "37_backup_tasks_by_backup": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE INDEX relay_backup_tasks_backup
      ON relay_backup_tasks (backup_id, kind)
    `
  }),
  // The old ID of each instance from before 12-character IDs, whose Docker
  // resources and folders keep the names it gave them (instance-keys.ts).
  "38_instance_legacy_ids": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_instance_legacy_ids (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL
        CHECK (kind IN ('relay', 'server', 'app', 'database', 'tailscale')),
      legacy_id TEXT NOT NULL UNIQUE
    ) STRICT`
  }),
  // Schedules run in UTC, so what Hearth sent no longer names a time zone,
  // and a run worked out in the Relay's own zone moves to its UTC time.
  "39_schedules_in_utc": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const now = yield* Clock.currentTimeMillis
    yield* sql`
      UPDATE relay_schedules
      SET definition_json = json_remove(definition_json, '$.timezone')
    `
    const schedules = yield* sql<{
      cron: string | null
      enabled: number
      next_run_at: number | null
      schedule_id: string
    }>`
      SELECT schedule_id, enabled, next_run_at,
        json_extract(definition_json, '$.cron') AS cron
      FROM relay_schedules
    `
    for (const schedule of schedules) {
      if (schedule.cron === null) continue
      const nextRunAt = utcNextRunAt(
        schedule.cron,
        schedule.enabled === 1,
        schedule.next_run_at,
        now
      )
      if (nextRunAt === schedule.next_run_at) continue
      yield* sql`
        UPDATE relay_schedules SET next_run_at = ${nextRunAt}
        WHERE schedule_id = ${schedule.schedule_id}
      `
    }
  }),
  // An App's files take the file actions a game server's do. A client or
  // invitation given actions of its own keeps what it could do to an App's
  // files, under those actions.
  "40_instance_file_actions": moveCustomActions(migratedFileActions),
  // A database's and an App's power take the power actions a game server's
  // do. `database.power` covered every one, and so did `app.manage`, which
  // stays for configuring and deploying.
  "41_instance_power_actions": moveCustomActions(migratedPowerActions),
  // Deploying an instance again takes an action of its own. It went with
  // `app.manage` for an App and with `instance.create` for a game server's
  // reinstall, which both stay for what else they cover; `database.create`
  // replaces a database's container to change its limits, as a deploy does.
  "42_instance_deploy_action": moveCustomActions(migratedDeployActions),
  // Changing an instance's resource limits takes an action of its own. It
  // went with `instance.create` and `database.create`, and with
  // `app.manage` for an App, which all stay for what else they cover.
  "43_instance_limits_action": moveCustomActions(migratedLimitActions),
  // Saving an instance's web routes takes changing its network, whatever
  // kind it is. An App's went with `app.manage`, which stays for what else
  // it covers.
  "44_instance_route_action": moveCustomActions(migratedRouteActions),
  // A shell in any kind of instance takes one action. An App's had its own;
  // a database's took importing a dump, which stays for that alone and
  // isn't widened to every shell on the Relay.
  "45_instance_terminal_action": moveCustomActions(migratedTerminalActions),
  // Reading any kind of instance's logs takes one action. An App's and a
  // database's had their own.
  "46_instance_logs_action": moveCustomActions(migratedLogActions),
  // Hearth keeps each instance's primary address. The routes marked primary
  // wait here until Hearth has taken them.
  "47_carried_primary_routes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE IF NOT EXISTS relay_carried_primary_routes (
        route_id TEXT PRIMARY KEY NOT NULL,
        instance_id TEXT NOT NULL
      ) STRICT
    `
    const [marked] = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM pragma_table_info('relay_web_routes')
      WHERE name = 'is_primary'
    `
    if (Number(marked?.count ?? 0) === 0) return
    yield* sql`
      INSERT OR IGNORE INTO relay_carried_primary_routes (route_id, instance_id)
      SELECT id, instance_id FROM relay_web_routes WHERE is_primary = 1
    `
    yield* sql`ALTER TABLE relay_web_routes DROP COLUMN is_primary`
  }),
  // Each tailnet's stack becomes a tunnel with an ID of its own,
  // keeping the network's folder and containers by its old key.
  "48_tunnel_legacy_ids": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP TABLE IF EXISTS relay_instance_legacy_ids_next`
    yield* sql`CREATE TABLE relay_instance_legacy_ids_next (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL CHECK (
        kind IN ('relay', 'server', 'app', 'database', 'tailscale', 'tunnel')
      ),
      legacy_id TEXT NOT NULL UNIQUE
    ) STRICT`
    yield* sql`
      INSERT INTO relay_instance_legacy_ids_next (id, kind, legacy_id)
      SELECT id, kind, legacy_id FROM relay_instance_legacy_ids
    `
    yield* sql`DROP TABLE relay_instance_legacy_ids`
    yield* sql`
      ALTER TABLE relay_instance_legacy_ids_next
      RENAME TO relay_instance_legacy_ids
    `
  }),
  // Reading the Relay's own state moved to its host files, which take
  // their own action, so `relay.database.read` allows nothing and is gone.
  "49_relay_database_action": moveCustomActions((actions) =>
    actions.filter((action) => action !== "relay.database.read")
  ),
  // A backup destination took a 12-character ID in place of its UUID, one
  // hashed from the other so the Relay arrives at it on its own. The
  // schedules it stored name the destination each backup step goes to, and
  // the backups it took or has yet to take name it for Hearth to catalog.
  "50_backup_destination_ids": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const schedules = yield* sql<{ id: string; json: string }>`
      SELECT schedule_id AS id, definition_json AS json FROM relay_schedules
    `
    for (const row of schedules) {
      const moved = yield* withMigratedDestinationIds(row.json, (stored) =>
        Predicate.isObject(stored) && Array.isArray(stored.actions)
          ? (stored.actions as ReadonlyArray<unknown>).map((action) =>
              Predicate.isObject(action) ? action.destination : null
            )
          : []
      )
      if (moved === null) continue
      yield* sql`
        UPDATE relay_schedules SET definition_json = ${moved}
        WHERE schedule_id = ${row.id}
      `
    }
    const tasks = yield* sql<{ id: string; json: string }>`
      SELECT task_id AS id, input_json AS json FROM relay_backup_tasks
      WHERE kind = 'create'
    `
    for (const row of tasks) {
      const moved = yield* withMigratedDestinationIds(row.json, (stored) =>
        Predicate.isObject(stored) ? [stored.catalog] : []
      )
      if (moved === null) continue
      yield* sql`
        UPDATE relay_backup_tasks SET input_json = ${moved}
        WHERE task_id = ${row.id}
      `
    }
  }),
  // A schedule's full backups to a bucket are Hearth's to take, so a
  // schedule no longer comes with the bucket's keys, and the ones stored
  // schedules came with are dropped. So are those of a scheduled backup to
  // a bucket still waiting to be made with them: Hearth no longer records
  // one it didn't take, so made now it would be a file in the bucket that
  // nothing restores or deletes. It fails instead, saying why; the
  // schedule's next run is Hearth's to take.
  "51_schedule_bucket_keys": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const schedules = yield* sql<{ id: string; json: string }>`
      SELECT schedule_id AS id, definition_json AS json FROM relay_schedules
    `
    for (const row of schedules) {
      const kept = withoutScheduleBucketKeys(row.json)
      if (kept === null) continue
      yield* sql`
        UPDATE relay_schedules SET definition_json = ${kept}
        WHERE schedule_id = ${row.id}
      `
    }
    const waiting = yield* sql<{ id: string; json: string }>`
      SELECT task_id AS id, input_json AS json FROM relay_backup_tasks
      WHERE kind = 'create' AND status IN ('queued', 'running')
    `
    const now = Date.now()
    for (const row of waiting) {
      const kept = withoutTaskBucketKeys(row.json)
      if (kept === null) continue
      yield* sql`
        UPDATE relay_backup_tasks
        SET input_json = ${kept}, status = 'failed',
            error = ${"Taken with the bucket's keys before Kiln updated; its schedule's next run is Hearth's to take"},
            finished_at = ${now}, updated_at = ${now}
        WHERE task_id = ${row.id}
      `
    }
  }),
  // Hearth signs each request to a restic repository in a bucket, so a
  // schedule or task names the repository and holds nothing of the bucket.
  // Every stored one came with where it is, and any not yet finished with
  // the bucket's keys. All of them are rewritten, finished ones too, so each
  // can still be read and what waits still runs.
  "52_repository_bucket_keys": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const schedules = yield* sql<{ id: string; json: string }>`
      SELECT schedule_id AS id, definition_json AS json FROM relay_schedules
    `
    for (const row of schedules) {
      const named = withNamedRepositories(row.json)
      if (named === null) continue
      yield* sql`
        UPDATE relay_schedules SET definition_json = ${named}
        WHERE schedule_id = ${row.id}
      `
    }
    const tasks = yield* sql<{ id: string; json: string }>`
      SELECT task_id AS id, input_json AS json FROM relay_backup_tasks
    `
    for (const row of tasks) {
      const named = withNamedRepositories(row.json)
      if (named === null) continue
      yield* sql`
        UPDATE relay_backup_tasks SET input_json = ${named}
        WHERE task_id = ${row.id}
      `
    }
  }),
  // A database opened to the internet, which the Relay keeps open across
  // restarts and its own deployments: Docker's labels can't change.
  "53_database_public": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS relay_database_public (
      database_id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL,
      port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
      certificate_sha256 TEXT,
      root_local INTEGER NOT NULL DEFAULT 0 CHECK (root_local IN (0, 1))
    ) STRICT`
  }),
  // A public database has the names in its Domains table, one certificate
  // for them all, as a JSON array, the first its certificate's main name.
  "54_database_public_hostnames": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{
      name: string
    }>`PRAGMA table_info(relay_database_public)`
    if (columns.some(({ name }) => name === "hostnames")) return
    yield* sql`ALTER TABLE relay_database_public
      ADD COLUMN hostnames TEXT NOT NULL DEFAULT '[]'`
    yield* sql`UPDATE relay_database_public SET hostnames = json_array(hostname)`
    yield* sql`ALTER TABLE relay_database_public DROP COLUMN hostname`
  }),
  // Each of its names has a certificate of its own, which its gate serves,
  // so the database no longer keeps one to remember.
  "55_database_public_gate_certificates": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{
      name: string
    }>`PRAGMA table_info(relay_database_public)`
    if (!columns.some(({ name }) => name === "certificate_sha256")) return
    yield* sql`ALTER TABLE relay_database_public DROP COLUMN certificate_sha256`
  }),
  // A route its App's Kiln file set says so, where the route is kept.
  "56_web_route_kiln_file": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info('relay_web_routes')
    `
    if (columns.some((column) => column.name === "kiln_file")) return
    yield* sql`
      ALTER TABLE relay_web_routes
      ADD COLUMN kiln_file INTEGER NOT NULL DEFAULT 0
        CHECK (kiln_file IN (0, 1))
    `
  }),
  "57_failed_app_builds": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info('relay_app_deployment_images')
    `
    if (columns.some((column) => column.name === "failed")) return
    yield* sql`ALTER TABLE relay_app_deployment_images
      ADD COLUMN failed INTEGER NOT NULL DEFAULT 0 CHECK (failed IN (0, 1))`
  }),
  // Routes saved before Traefik compressed any are compressed like new ones.
  "58_web_route_compress": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info('relay_web_routes')
    `
    if (columns.some((column) => column.name === "compress")) return
    yield* sql`
      ALTER TABLE relay_web_routes
      ADD COLUMN compress INTEGER NOT NULL DEFAULT 1
        CHECK (compress IN (0, 1))
    `
  }),
  // The order a Relay recorded its finished runs in, for Hearth to ask for
  // those after the last it has.
  "59_schedule_run_finished_order": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info('relay_schedule_runs')
    `
    if (columns.some((column) => column.name === "finished_order")) return
    yield* sql`ALTER TABLE relay_schedule_runs ADD COLUMN finished_order INTEGER`
    yield* sql`UPDATE relay_schedule_runs SET finished_order = ordered.position
      FROM (
        SELECT run_id, ROW_NUMBER() OVER (ORDER BY finished_at, run_id)
          AS position
          FROM relay_schedule_runs WHERE status <> 'running'
      ) AS ordered
      WHERE ordered.run_id = relay_schedule_runs.run_id`
    yield* sql`CREATE UNIQUE INDEX relay_schedule_runs_finished_order
      ON relay_schedule_runs (finished_order) WHERE finished_order IS NOT NULL`
  }),
})

// A public database's names, as saved; none when unreadable, which no
// certificate matches.
function storedHostnames(json: string): ReadonlyArray<string> {
  const stored = Result.getOrElse(
    Result.try(() => JSON.parse(json) as unknown),
    () => null
  )
  return Array.isArray(stored) ? stored.filter(Predicate.isString) : []
}

// Stored JSON with each restic repository in a bucket as its ID alone, which
// ends its folder in the bucket; or null when it holds none.
function withNamedRepositories(json: string): string | null {
  let changed = false
  const named = Result.getOrNull(
    Result.try(
      () =>
        JSON.parse(json, (_key, value: unknown) => {
          if (
            !Predicate.isObject(value) ||
            !("repositoryPrefix" in value) ||
            !Predicate.isString(value.repositoryPrefix)
          ) {
            return value
          }
          changed = true
          return {
            kind: "s3",
            repositoryId: value.repositoryPrefix.split("/").at(-1),
          }
        }) as unknown
    )
  )
  return changed ? JSON.stringify(named) : null
}

// A waiting create's input without the keys of the bucket it was to be
// uploaded to, or null for one that held none.
function withoutTaskBucketKeys(inputJson: string): string | null {
  const input = Result.getOrNull(
    Result.try(() => JSON.parse(inputJson) as unknown)
  )
  if (!Predicate.isObject(input) || !Predicate.isObject(input.destination)) {
    return null
  }
  const destination = input.destination
  if (
    destination.kind !== "s3" ||
    !("secretAccessKey" in destination || "accessKeyId" in destination)
  ) {
    return null
  }
  const { accessKeyId: _, secretAccessKey: __, ...kept } = destination
  return JSON.stringify({ ...input, destination: kept })
}

// A stored schedule without what it held of the buckets its full backups go
// to, or null for one that held nothing of them. Anything unreadable is
// left as it is, for whatever reads it to settle.
function withoutScheduleBucketKeys(definitionJson: string): string | null {
  const definition = Result.getOrNull(
    Result.try(() => JSON.parse(definitionJson) as unknown)
  )
  if (!Predicate.isObject(definition) || !Array.isArray(definition.actions)) {
    return null
  }
  let changed = false
  for (const action of definition.actions as ReadonlyArray<unknown>) {
    if (!Predicate.isObject(action) || !Array.isArray(action.executions)) {
      continue
    }
    for (const execution of action.executions as ReadonlyArray<unknown>) {
      if (!Predicate.isObject(execution)) continue
      const destination = execution.destination
      if (
        !Predicate.isObject(destination) ||
        destination.kind !== "s3" ||
        Object.keys(destination).length === 1
      ) {
        continue
      }
      execution.destination = { kind: "s3" }
      changed = true
    }
  }
  return changed ? JSON.stringify(definition) : null
}

// Stored JSON with each old destination ID that `holders` finds in it, as a
// `storageId`, moved to its new one; or null when it holds none. Anything
// unreadable is left as it is, for whatever reads it to settle.
function withMigratedDestinationIds(
  json: string,
  holders: (stored: unknown) => ReadonlyArray<unknown>
) {
  return Effect.gen(function* () {
    const stored = Result.getOrNull(
      Result.try(() => JSON.parse(json) as unknown)
    )
    if (stored === null) return null
    let changed = false
    for (const holder of holders(stored)) {
      if (
        !Predicate.isObject(holder) ||
        !isLegacyBackupDestinationId(holder.storageId)
      ) {
        continue
      }
      const legacy = holder.storageId
      holder.storageId = yield* Effect.promise(() =>
        migratedBackupDestinationId(legacy)
      )
      changed = true
    }
    return changed ? JSON.stringify(stored) : null
  })
}

// Rewrites the actions of every client and invitation given actions of its
// own, when an action is replaced by ones every instance takes, or dropped.
function moveCustomActions(
  move: (actions: ReadonlyArray<string>) => Array<string>
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    for (const table of ["relay_clients", "relay_invitations"]) {
      const rows = yield* sql<{ actions_json: string; id: string }>`
        SELECT id, actions_json FROM ${sql(table)} WHERE role = 'custom'
      `
      for (const row of rows) {
        const stored = Result.getOrElse(
          Result.try(() => JSON.parse(row.actions_json) as unknown),
          () => null
        )
        // Anything unreadable grants nothing, and is kept as it is.
        if (!Array.isArray(stored) || !stored.every(Predicate.isString)) {
          continue
        }
        const actions = move(stored)
        if (actions.join() === stored.join()) continue
        yield* sql`
          UPDATE ${sql(table)} SET actions_json = ${JSON.stringify(actions)}
          WHERE id = ${row.id}
        `
      }
    }
  })
}

// The App IDs a Hearth still owes, as stored; anything unreadable owes
// nothing it can name, so it's kept as it is.
function decodeUnresolved(json: string): Array<string> {
  return Result.getOrElse(
    Result.try(() => {
      const parsed = JSON.parse(json) as unknown
      return Array.isArray(parsed) ? parsed.filter(Predicate.isString) : []
    }),
    () => []
  )
}

function scrubBackupTaskInputJson(inputJson: string): string {
  return Result.getOrElse(
    Result.try(() => {
      const parsed = JSON.parse(inputJson) as unknown
      return JSON.stringify(omitBackupSecrets(parsed))
    }),
    () => "{}"
  )
}

const makeRelayStateStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // In WAL mode, NORMAL commits without waiting for the disk: a Relay crash
  // or restart loses nothing, and only a host power loss can roll back the
  // last moments of commits. FULL cost about 2.5 ms a commit on a Relay.
  yield* sql`PRAGMA synchronous = NORMAL`
  yield* SqliteMigrator.run({ loader: migrations })

  // A provisioning request for a key or an instance whose job another
  // request made.
  const provisioningConflict = () =>
    new ProvisioningConflictError({
      message:
        "Another request to create this instance, with different settings, is already under way",
    })
  const run = <T>(operation: string, effect: Effect.Effect<T, unknown>) =>
    effect.pipe(
      Effect.mapError((cause) => RelayStateError.make({ operation, cause })),
      Effect.withSpan(`relay.state.${operation}`)
    )
  // A hot path, as a running backup's progress written every half second:
  // the same errors, without a span tree in its task's trace for each write.
  const runUntraced = <T>(
    operation: string,
    effect: Effect.Effect<T, unknown>
  ) =>
    effect.pipe(
      Effect.mapError((cause) => RelayStateError.make({ operation, cause })),
      Effect.withTracerEnabled(false)
    )

  const selectOperation = (clientId: string, operationId: string) =>
    sql<Omit<RelayOperationRecord, "retryable"> & { retryable: number }>`
      SELECT client_id AS clientId, operation_id AS operationId,
        operation, payload_sha256 AS payloadSha256, status,
        error_code AS errorCode,
        error_message AS errorMessage, retryable, started_at AS startedAt,
        finished_at AS finishedAt
      FROM relay_operations
      WHERE client_id = ${clientId} AND operation_id = ${operationId}
      LIMIT 1
    `.pipe(
      Effect.map((rows): RelayOperationRecord | null =>
        rows[0] ? { ...rows[0], retryable: rows[0].retryable === 1 } : null
      )
    )

  const insertAppVolumeReferences = (
    clientId: string,
    appId: string,
    volumeIds: ReadonlyArray<string>
  ) =>
    Effect.forEach(
      new Set(volumeIds),
      (volumeId) => sql`
        INSERT INTO relay_app_volume_references (client_id, app_id, volume_id)
        VALUES (${clientId}, ${appId}, ${volumeId})
      `,
      { discard: true }
    )

  // Takes Apps off what a Hearth still owes, or off every Hearth's.
  const resolveAppVolumeReferences = (
    clientId: string | null,
    appIds: ReadonlySet<string>
  ) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ clientId: string; unresolvedJson: string }>`
        SELECT client_id AS clientId, unresolved_json AS unresolvedJson
        FROM relay_volume_reference_imports
      `
      for (const row of rows) {
        if (clientId !== null && row.clientId !== clientId) continue
        const unresolved = decodeUnresolved(row.unresolvedJson)
        const remaining = unresolved.filter((appId) => !appIds.has(appId))
        if (remaining.length === unresolved.length) continue
        yield* sql`
          UPDATE relay_volume_reference_imports
          SET unresolved_json = ${JSON.stringify(remaining)}
          WHERE client_id = ${row.clientId}
        `
      }
    })

  const decodeClientRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayClientRowSchema)
  )
  const decodeInvitationRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayInvitationRowSchema)
  )
  const decodeWebRouteRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayWebRouteRowSchema)
  )
  const decodePendingPrimaryPortRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayPendingPrimaryPortRowSchema)
  )
  const decodeLifecycleEventRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayLifecycleEventRowSchema)
  )
  const decodeRuntimeRecoveryRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayRuntimeRecoveryRowSchema)
  )
  const decodeBackupTaskRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayBackupTaskRowSchema)
  )
  const decodeProvisioningJobRows = Schema.decodeUnknownEffect(
    Schema.Array(RelayProvisioningJobRowSchema)
  )

  const pendingPrimaryPorts = Effect.fn("RelayStateStore.pendingPrimaryPorts")(
    function* (instanceId?: string) {
      const rows = instanceId
        ? yield* sql<Record<string, unknown>>`
          SELECT
            instance_id AS instanceId,
            internal_port AS internalPort,
            protocol
          FROM relay_pending_primary_ports
          WHERE instance_id = ${instanceId}
          LIMIT 1
        `
        : yield* sql<Record<string, unknown>>`
          SELECT
            instance_id AS instanceId,
            internal_port AS internalPort,
            protocol
          FROM relay_pending_primary_ports
          ORDER BY instance_id ASC
        `
      const decoded = yield* decodePendingPrimaryPortRows(rows)
      return decoded.map(
        (row) =>
          ({
            id: "primary",
            instanceId: row.instanceId,
            internalPort: row.internalPort,
            name: "Default Server",
            protocol: row.protocol,
          }) satisfies RelayStoredPendingPrimaryPort
      )
    }
  )

  const runtimeRecoveries = Effect.fn("RelayStateStore.runtimeRecoveries")(
    function* (instanceId?: string) {
      const rows = instanceId
        ? yield* sql<Record<string, unknown>>`
            SELECT
              instance_id AS instanceId,
              desired_state AS desiredState,
              phase,
              attempts,
              next_attempt_at AS nextAttemptAt,
              last_started_at AS lastStartedAt,
              last_exit_code AS lastExitCode,
              last_exit_at AS lastExitAt,
              last_oom_killed AS lastOomKilled,
              last_reason AS lastReason,
              last_runtime_ms AS lastRuntimeMs,
              stop_pending AS stopPending,
              updated_at AS updatedAt
            FROM relay_runtime_recovery
            WHERE instance_id = ${instanceId}
            LIMIT 1
          `
        : yield* sql<Record<string, unknown>>`
            SELECT
              instance_id AS instanceId,
              desired_state AS desiredState,
              phase,
              attempts,
              next_attempt_at AS nextAttemptAt,
              last_started_at AS lastStartedAt,
              last_exit_code AS lastExitCode,
              last_exit_at AS lastExitAt,
              last_oom_killed AS lastOomKilled,
              last_reason AS lastReason,
              last_runtime_ms AS lastRuntimeMs,
              stop_pending AS stopPending,
              updated_at AS updatedAt
            FROM relay_runtime_recovery
            ORDER BY instance_id ASC
          `
      const decoded = yield* decodeRuntimeRecoveryRows(rows)
      return decoded.map(
        (row) =>
          ({
            ...row,
            lastOomKilled: row.lastOomKilled === 1,
            stopPending: row.stopPending === 1,
          }) satisfies RelayRuntimeRecoveryRecord
      )
    }
  )

  const lifecycleSessions = Effect.fn("RelayStateStore.lifecycleSessions")(
    function* () {
      const rows = yield* sql<Record<string, unknown>>`
      SELECT
        instance_id AS instanceId,
        state,
        time
      FROM relay_instance_lifecycle_events
      ORDER BY instance_id ASC, time ASC
    `
      const decoded = yield* decodeLifecycleEventRows(rows)
      const sessions = new Map<string, Array<RelayInstanceLifecycleEvent>>()
      for (const { instanceId, state, time } of decoded) {
        const events = sessions.get(instanceId) ?? []
        events.push({ state, time })
        sessions.set(instanceId, events)
      }
      return Array.from(sessions, ([instanceId, events]) => ({
        events,
        instanceId,
      }))
    }
  )

  const backupTaskFromRow = Effect.fn("RelayStateStore.backupTaskFromRow")(
    function* (row: typeof RelayBackupTaskRowSchema.Type) {
      const input = yield* decodeBackupTaskInput(row.inputJson)
      const result = row.resultJson
        ? yield* decodeBackupTaskResult(row.resultJson)
        : null
      return {
        backupId: row.backupId,
        bytesCompleted: row.bytesCompleted,
        bytesTotal: row.bytesTotal,
        createdAt: row.createdAt,
        currentArtifactId: row.currentArtifactId,
        currentPath: row.currentPath,
        error: row.error,
        errorCode: row.errorCode,
        finishedAt: row.finishedAt,
        input,
        inputRefreshRequired: row.inputRefreshRequired === 1,
        kind: row.kind,
        phase: row.phase,
        result,
        startedAt: row.startedAt,
        status: row.status,
        taskId: row.taskId,
        updatedAt: row.updatedAt,
      } satisfies RelayBackupTask
    }
  )

  const backupTaskRows = Effect.fn("RelayStateStore.backupTaskRows")(function* (
    filter:
      | { readonly taskId: string }
      | {
          readonly after: {
            readonly taskId: string
            readonly updatedAt: number
          }
          readonly limit: number
        }
      | { readonly current: ReadonlyArray<string> }
  ) {
    if ("taskId" in filter) {
      return yield* sql<Record<string, unknown>>`
          SELECT
              task_id AS taskId,
              backup_id AS backupId,
              kind,
              status,
              input_json AS inputJson,
              input_refresh_required AS inputRefreshRequired,
              result_json AS resultJson,
              bytes_completed AS bytesCompleted,
              bytes_total AS bytesTotal,
              phase,
              current_artifact_id AS currentArtifactId,
              current_path AS currentPath,
              error,
              error_code AS errorCode,
              created_at AS createdAt,
              started_at AS startedAt,
              finished_at AS finishedAt,
              updated_at AS updatedAt
          FROM relay_backup_tasks
          WHERE task_id = ${filter.taskId}
          LIMIT 1
        `
    }
    if ("after" in filter) {
      return yield* sql<Record<string, unknown>>`
          SELECT
              task_id AS taskId,
              backup_id AS backupId,
              kind,
              status,
              input_json AS inputJson,
              input_refresh_required AS inputRefreshRequired,
              result_json AS resultJson,
              bytes_completed AS bytesCompleted,
              bytes_total AS bytesTotal,
              phase,
              current_artifact_id AS currentArtifactId,
              current_path AS currentPath,
              error,
              error_code AS errorCode,
              created_at AS createdAt,
              started_at AS startedAt,
              finished_at AS finishedAt,
              updated_at AS updatedAt
          FROM relay_backup_tasks
          WHERE kind <> 'prune'
            AND (
              updated_at > ${filter.after.updatedAt}
              OR (
                updated_at = ${filter.after.updatedAt}
                AND task_id > ${filter.after.taskId}
              )
            )
          ORDER BY updated_at ASC, task_id ASC
          LIMIT ${filter.limit}
        `
    }
    return filter.current.length > 0
      ? yield* sql<Record<string, unknown>>`
          SELECT
              task_id AS taskId,
              backup_id AS backupId,
              kind,
              status,
              input_json AS inputJson,
              input_refresh_required AS inputRefreshRequired,
              result_json AS resultJson,
              bytes_completed AS bytesCompleted,
              bytes_total AS bytesTotal,
              phase,
              current_artifact_id AS currentArtifactId,
              current_path AS currentPath,
              error,
              error_code AS errorCode,
              created_at AS createdAt,
              started_at AS startedAt,
              finished_at AS finishedAt,
              updated_at AS updatedAt
          FROM relay_backup_tasks
          WHERE kind <> 'prune'
            AND (
              status IN ('queued', 'running')
              OR task_id IN ${sql.in(filter.current)}
            )
          ORDER BY updated_at ASC, task_id ASC
        `
      : yield* sql<Record<string, unknown>>`
          SELECT
              task_id AS taskId,
              backup_id AS backupId,
              kind,
              status,
              input_json AS inputJson,
              input_refresh_required AS inputRefreshRequired,
              result_json AS resultJson,
              bytes_completed AS bytesCompleted,
              bytes_total AS bytesTotal,
              phase,
              current_artifact_id AS currentArtifactId,
              current_path AS currentPath,
              error,
              error_code AS errorCode,
              created_at AS createdAt,
              started_at AS startedAt,
              finished_at AS finishedAt,
              updated_at AS updatedAt
          FROM relay_backup_tasks
          WHERE kind <> 'prune' AND status IN ('queued', 'running')
          ORDER BY updated_at ASC, task_id ASC
        `
  })

  const backupTasks = Effect.fn("RelayStateStore.backupTasks")(
    function* (filter: { readonly taskId: string }) {
      const rows = yield* backupTaskRows(filter)
      const decoded = yield* decodeBackupTaskRows(rows)
      return yield* Effect.forEach(decoded, backupTaskFromRow)
    }
  )

  // Queues a task inside a transaction the caller holds, or answers the one
  // already under its ID.
  const enqueueTask = Effect.fn("RelayStateStore.enqueueTask")(function* (
    input: BackupTaskInput,
    now: number
  ) {
    const existing = (yield* backupTasks({ taskId: input.taskId }))[0]
    if (existing) {
      if (
        existing.backupId !== input.backupId ||
        existing.kind !== input.kind ||
        existing.input.target.kind !== input.target.kind ||
        existing.input.target.id !== input.target.id
      ) {
        return yield* Effect.fail(
          new Error("Backup task ID already has different input")
        )
      }
      if (existing.inputRefreshRequired) {
        yield* sql`
          UPDATE relay_backup_tasks
          SET input_json = ${JSON.stringify(input)},
              input_refresh_required = 0,
              error = NULL,
              error_code = NULL,
              phase = NULL,
              current_artifact_id = NULL,
              current_path = NULL,
              updated_at = ${now}
          WHERE task_id = ${input.taskId}
            AND status = 'queued'
            AND input_refresh_required = 1
        `
        return (yield* backupTasks({ taskId: input.taskId }))[0] ?? existing
      }
      return existing
    }
    // A create that arrives after its backup's delete, as one Hearth
    // sent just before it was deleted, mustn't write what that delete
    // already removed: it's recorded cancelled, never run.
    const deleted =
      input.kind === "create" &&
      (yield* sql<{ taskId: string }>`
        SELECT task_id AS taskId
        FROM relay_backup_tasks
        WHERE backup_id = ${input.backupId} AND kind = 'delete'
        LIMIT 1
      `).length > 0
    yield* sql`
      INSERT INTO relay_backup_tasks (
        task_id,
        backup_id,
        kind,
        status,
        input_json,
        error,
        finished_at,
        created_at,
        updated_at
      ) VALUES (
        ${input.taskId},
        ${input.backupId},
        ${input.kind},
        ${deleted ? "cancelled" : "queued"},
        ${deleted ? scrubBackupTaskInputJson(JSON.stringify(input)) : JSON.stringify(input)},
        ${deleted ? "The backup was deleted before this create arrived" : null},
        ${deleted ? now : null},
        ${now},
        ${now}
      )
    `
    if (input.kind === "export") {
      yield* pruneSupersededExportTasks()
    }
    const created = (yield* backupTasks({ taskId: input.taskId }))[0]
    return yield* created
      ? Effect.succeed(created)
      : Effect.fail(new Error("Backup task was not persisted"))
  })

  // The backups that waited or started since `dueAt`, oldest first, of what
  // `inputs` back up. One since deleted is none.
  const backupsSince = Effect.fn("RelayStateStore.backupsSince")(function* (
    inputs: ReadonlyArray<ScheduledBackupInput>,
    dueAt: number
  ) {
    const rows = yield* sql<{ taskId: string }>`
      SELECT task_id AS taskId
      FROM relay_backup_tasks AS task
      WHERE kind = 'create'
        AND status IN ('queued', 'running', 'succeeded')
        AND (started_at IS NULL OR started_at >= ${dueAt})
        AND json_extract(input_json, '$.target.id')
          IN ${sql.in([...new Set(inputs.map(({ target }) => target.id))])}
        AND NOT EXISTS (
          SELECT 1
          FROM relay_backup_tasks AS deletion
          WHERE deletion.backup_id = task.backup_id
            AND deletion.kind = 'delete'
        )
      ORDER BY created_at ASC, task_id ASC
    `
    // One that can't be read is the worker's to fail, and is none to share.
    const tasks = yield* Effect.forEach(rows, ({ taskId }) =>
      backupTasks({ taskId }).pipe(Effect.orElseSucceed(() => []))
    )
    return tasks.flat()
  })

  const provisioningJobs = Effect.fn("RelayStateStore.provisioningJobs")(
    function* (
      filter:
        | { readonly idempotencyKey: string }
        | { readonly instanceId: string }
        | undefined
    ) {
      const rows = filter
        ? "instanceId" in filter
          ? yield* sql<Record<string, unknown>>`
              SELECT instance_id AS instanceId,
                     kind,
                     idempotency_key AS idempotencyKey,
                     status,
                     input_json AS inputJson,
                     placeholder_json AS placeholderJson,
                     error,
                     attempt,
                     created_at AS createdAt,
                     updated_at AS updatedAt
              FROM relay_instance_provisioning_jobs
              WHERE instance_id = ${filter.instanceId}
              LIMIT 1
            `
          : yield* sql<Record<string, unknown>>`
              SELECT instance_id AS instanceId,
                     kind,
                     idempotency_key AS idempotencyKey,
                     status,
                     input_json AS inputJson,
                     placeholder_json AS placeholderJson,
                     error,
                     attempt,
                     created_at AS createdAt,
                     updated_at AS updatedAt
              FROM relay_instance_provisioning_jobs
              WHERE idempotency_key = ${filter.idempotencyKey}
              LIMIT 1
            `
        : yield* sql<Record<string, unknown>>`
            SELECT instance_id AS instanceId,
                   kind,
                   idempotency_key AS idempotencyKey,
                   status,
                   input_json AS inputJson,
                   placeholder_json AS placeholderJson,
                   error,
                   attempt,
                   created_at AS createdAt,
                   updated_at AS updatedAt
            FROM relay_instance_provisioning_jobs
            ORDER BY created_at ASC, instance_id ASC
          `
      const decoded = yield* decodeProvisioningJobRows(rows)
      return yield* Effect.forEach(decoded, (row) =>
        Effect.try({
          try: (): RelayProvisioningJob => {
            const schemas = provisioningSchemas[row.kind]
            // Each kind's input and placeholder parse with its own schemas,
            // which TypeScript can't follow through the indexed lookup.
            return {
              attempt: row.attempt,
              createdAt: row.createdAt,
              error: row.error,
              idempotencyKey: row.idempotencyKey,
              input: schemas.input.parse(JSON.parse(row.inputJson)),
              instanceId: row.instanceId,
              kind: row.kind,
              placeholder: schemas.placeholder.parse(
                JSON.parse(row.placeholderJson)
              ),
              status: row.status,
              updatedAt: row.updatedAt,
            } as RelayProvisioningJob
          },
          catch: (cause) => cause,
        })
      )
    }
  )

  const warnedUnparseableTaskIds = new Set<string>()
  // Rows read for one page of the journal, before its byte budget cuts it.
  const backupTaskPageRows = 500
  // Hearth reads the journal every few minutes, so a week is long past
  // anything it hasn't read. The latest finished stay for looking into what
  // the Relay did.
  const backupJournalKeepMs = 7 * 24 * 60 * 60_000
  const backupJournalKeepLatest = 20
  const insertBackupPrune = (prune: ScheduledBackupPrune, now: number) =>
    Effect.gen(function* () {
      const waiting = yield* sql`
        SELECT task_id
        FROM relay_backup_tasks
        WHERE kind = 'prune'
          AND status = 'queued'
          AND maintenance_key = ${prune.repositoryKey}
        LIMIT 1
      `
      if (waiting[0]) return
      yield* sql`
        INSERT INTO relay_backup_tasks (
          task_id,
          backup_id,
          kind,
          status,
          input_json,
          maintenance_key,
          created_at,
          updated_at
        ) VALUES (
          ${prune.input.taskId},
          ${prune.input.backupId},
          'prune',
          'queued',
          ${JSON.stringify(prune.input)},
          ${prune.repositoryKey},
          ${now},
          ${now}
        )
      `
    })
  const pruneSupersededExportTasks = () => sql`
    DELETE FROM relay_backup_tasks
    WHERE kind = 'export'
      AND status IN ('succeeded', 'failed', 'cancelled')
      AND EXISTS (
        SELECT 1
        FROM relay_backup_tasks AS newer
        WHERE newer.kind = 'export'
          AND newer.backup_id = relay_backup_tasks.backup_id
          AND (
            newer.updated_at > relay_backup_tasks.updated_at
            OR (
              newer.updated_at = relay_backup_tasks.updated_at
              AND newer.task_id > relay_backup_tasks.task_id
            )
          )
      )
  `

  // Rows as tasks, as forgiving as a list must be: a row that can't be read
  // is skipped, saying so once, or reported failed when enough of it can be.
  const lenientBackupTasks = Effect.fn("RelayStateStore.lenientBackupTasks")(
    function* (rows: ReadonlyArray<Record<string, unknown>>) {
      const tasks: RelayBackupTask[] = []
      for (const row of rows) {
        const decodedRow = yield* Schema.decodeUnknownEffect(
          RelayBackupTaskRowSchema
        )(row).pipe(Effect.result)
        if (Result.isFailure(decodedRow)) {
          const taskId = typeof row.taskId === "string" ? row.taskId : undefined
          if (taskId && !warnedUnparseableTaskIds.has(taskId)) {
            warnedUnparseableTaskIds.add(taskId)
            yield* Effect.logWarning("Skipped unparseable backup journal row", {
              taskId,
            })
          }
          continue
        }
        const decodedTask = yield* backupTaskFromRow(decodedRow.success).pipe(
          Effect.result
        )
        if (Result.isSuccess(decodedTask)) {
          tasks.push(decodedTask.success)
          continue
        }
        if (!warnedUnparseableTaskIds.has(decodedRow.success.taskId)) {
          warnedUnparseableTaskIds.add(decodedRow.success.taskId)
          yield* Effect.logWarning("Skipped unparseable backup journal row", {
            backupId: decodedRow.success.backupId,
            kind: decodedRow.success.kind,
            status: decodedRow.success.status,
            taskId: decodedRow.success.taskId,
          })
        }
        const fallback = fallbackFailedBackupTask(decodedRow.success)
        if (fallback) tasks.push(fallback)
      }
      return tasks
    }
  )

  // One page of the journal as Hearth reads it: the tasks changed after
  // `after`, in the order they changed, as many as fit `budgetBytes` (at
  // least one); every task still queued or running, and any Hearth names in
  // `taskIds`, on every page; and where the next page starts, or null on the
  // last. A row that can't be read is passed over, so it never holds a page
  // up. Sizes are of the tasks as stored, which is no smaller than what the
  // Relay sends.
  const backupTaskPage = Effect.fn("RelayStateStore.backupTaskPage")(
    function* (query: {
      readonly after: { readonly taskId: string; readonly updatedAt: number }
      readonly budgetBytes: number
      readonly taskIds: ReadonlyArray<string>
    }) {
      yield* pruneSupersededExportTasks()
      const current = yield* lenientBackupTasks(
        yield* backupTaskRows({ current: query.taskIds })
      )
      const rows = yield* backupTaskRows({
        after: query.after,
        limit: backupTaskPageRows + 1,
      })
      const changed: RelayBackupTask[] = []
      // What's left of the budget once the page carries the current tasks.
      let used = current.reduce(
        (total, task) => total + Buffer.byteLength(JSON.stringify(task)),
        0
      )
      let last: { taskId: string; updatedAt: number } | null = null
      let taken = 0
      // A task the page already carries as current isn't sent twice.
      const carried = new Set(current.map((task) => task.taskId))
      for (const row of rows.slice(0, backupTaskPageRows)) {
        const [read] = yield* lenientBackupTasks([row])
        const task = read && !carried.has(read.taskId) ? read : undefined
        const bytes = task ? Buffer.byteLength(JSON.stringify(task)) : 0
        if (changed.length > 0 && used + bytes > query.budgetBytes) break
        if (task) changed.push(task)
        used += bytes
        taken += 1
        last = { taskId: String(row.taskId), updatedAt: Number(row.updatedAt) }
      }
      const more = taken < rows.length
      return { changed, current, next: more ? last : null }
    }
  )

  const webRoutes = Effect.fn("RelayStateStore.webRoutes")(function* (
    instanceId?: string
  ) {
    const rows = instanceId
      ? yield* sql<Record<string, unknown>>`
          SELECT
            id,
            instance_id AS instanceId,
            hostname,
            name,
            path,
            service,
            strip_prefix AS stripPrefix,
            target_port AS targetPort,
            www,
            https_redirect AS httpsRedirect,
            compress,
            kiln_file AS kilnFile,
            redirect_to AS redirectTo,
            redirect_permanent AS redirectPermanent,
            redirect_preserve_path AS redirectPreservePath
          FROM relay_web_routes
          WHERE instance_id = ${instanceId}
          ORDER BY created_at ASC, rowid ASC
        `
      : yield* sql<Record<string, unknown>>`
          SELECT
            id,
            instance_id AS instanceId,
            hostname,
            name,
            path,
            service,
            strip_prefix AS stripPrefix,
            target_port AS targetPort,
            www,
            https_redirect AS httpsRedirect,
            compress,
            kiln_file AS kilnFile,
            redirect_to AS redirectTo,
            redirect_permanent AS redirectPermanent,
            redirect_preserve_path AS redirectPreservePath
          FROM relay_web_routes
          ORDER BY created_at ASC, rowid ASC
        `
    const decoded = yield* decodeWebRouteRows(rows)
    return decoded.map((row) => ({
      compress: row.compress === 1,
      hostname: row.hostname,
      httpsRedirect: row.httpsRedirect === 1,
      id: row.id,
      instanceId: row.instanceId,
      ...(row.kilnFile === 1 ? { kilnFile: true as const } : {}),
      name: row.name,
      path: row.path || null,
      redirect:
        row.redirectTo === null
          ? null
          : {
              permanent: row.redirectPermanent === 1,
              preservePath: row.redirectPreservePath === 1,
              to: row.redirectTo,
            },
      ...(row.service === null ? {} : { service: row.service }),
      stripPrefix: row.stripPrefix === 1,
      targetPort: row.targetPort,
      www: row.www,
    }))
  })

  const clientFromRow = Effect.fn("RelayStateStore.clientFromRow")(function* (
    row: typeof RelayClientRowSchema.Type
  ) {
    const [actions, origins, sourceCidrs] = yield* Effect.all([
      decodeJsonStringArray(row.actionsJson),
      decodeJsonStringArray(row.originsJson),
      decodeJsonStringArray(row.sourceCidrsJson),
    ])
    return {
      actions,
      createdAt: row.createdAt,
      id: row.id,
      invitationId: row.invitationId,
      lastAddress: row.lastAddress,
      lastSeenAt: row.lastSeenAt,
      name: row.name,
      origins,
      publicKey: row.publicKey,
      role: row.role,
      sourceCidrs,
    } satisfies RelayClientRecord
  })

  const findClientByPublicKey = Effect.fn(
    "RelayStateStore.findClientByPublicKey"
  )(function* (publicKey: string) {
    const rows = yield* sql<Record<string, unknown>>`
      SELECT
        id,
        name,
        created_at AS createdAt,
        invitation_id AS invitationId,
        last_address AS lastAddress,
        last_seen_at AS lastSeenAt,
        public_key AS publicKey,
        role,
        actions_json AS actionsJson,
        origins_json AS originsJson,
        source_cidrs_json AS sourceCidrsJson
      FROM relay_clients
      WHERE public_key = ${publicKey} AND revoked_at IS NULL
      LIMIT 1
    `
    const decoded = yield* decodeClientRows(rows)
    return decoded[0] ? yield* clientFromRow(decoded[0]) : null
  })

  const findClientById = Effect.fn("RelayStateStore.findClientById")(function* (
    clientId: string
  ) {
    const rows = yield* sql<Record<string, unknown>>`
        SELECT
          id,
          name,
          created_at AS createdAt,
          invitation_id AS invitationId,
          last_address AS lastAddress,
          last_seen_at AS lastSeenAt,
          public_key AS publicKey,
          role,
          actions_json AS actionsJson,
          origins_json AS originsJson,
          source_cidrs_json AS sourceCidrsJson
        FROM relay_clients
        WHERE id = ${clientId} AND revoked_at IS NULL
        LIMIT 1
      `
    const decoded = yield* decodeClientRows(rows)
    return decoded[0] ? yield* clientFromRow(decoded[0]) : null
  })

  const browserScopeId = (scope: RelayBrowserAuthorizationRevision["scope"]) =>
    scope.kind === "instance"
      ? scope.instanceId
      : scope.kind === "login_session"
        ? scope.loginSessionId
        : ""

  return RelayStateStore.of({
    schedules: makeRelayScheduleState(sql),
    instanceIds: makeRelayInstanceIdState(sql),
    listDatabaseConnections: () =>
      run(
        "list_database_connections",
        sql<RelayStoredDatabaseConnection>`
          SELECT member_kind AS memberKind, member_id AS memberId,
                 database_id AS databaseId, relay_id AS relayId
          FROM relay_database_connections
          ORDER BY member_kind, member_id, database_id
        `
      ),
    listMemberDatabaseConnections: (member) =>
      run(
        "list_member_database_connections",
        sql<RelayStoredDatabaseConnection>`
          SELECT member_kind AS memberKind, member_id AS memberId,
                 database_id AS databaseId, relay_id AS relayId
          FROM relay_database_connections
          WHERE member_kind = ${member.kind} AND member_id = ${member.id}
          ORDER BY database_id
        `
      ),
    setDatabaseConnection: (connection, connected) =>
      run(
        "set_database_connection",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* connected
              ? sql`
                  INSERT INTO relay_database_connections (
                    member_kind, member_id, database_id, relay_id
                  ) VALUES (
                    ${connection.memberKind}, ${connection.memberId},
                    ${connection.databaseId}, ${connection.relayId}
                  )
                  ON CONFLICT (member_kind, member_id, database_id)
                  DO UPDATE SET relay_id = excluded.relay_id
                `
              : sql`
                  DELETE FROM relay_database_connections
                  WHERE member_kind = ${connection.memberKind}
                    AND member_id = ${connection.memberId}
                    AND database_id = ${connection.databaseId}
                    AND relay_id = ${connection.relayId}
                `
            yield* sql`
              INSERT INTO relay_database_connection_choices (
                member_kind, member_id, database_id
              ) VALUES (
                ${connection.memberKind}, ${connection.memberId},
                ${connection.databaseId}
              )
              ON CONFLICT DO NOTHING
            `
          })
        )
      ),
    recoverDatabaseConnections: (connections) =>
      run(
        "recover_database_connections",
        sql.withTransaction(
          Effect.gen(function* () {
            const initialized = yield* sql`
              SELECT value FROM relay_metadata
              WHERE key = ${DATABASE_CONNECTION_RECOVERY_KEY}
            `
            if (initialized.length > 0) return
            for (const connection of connections) {
              yield* sql`
                INSERT INTO relay_database_connections (
                  member_kind, member_id, database_id, relay_id
                ) VALUES (
                  ${connection.memberKind}, ${connection.memberId},
                  ${connection.databaseId}, ${connection.relayId}
                )
                ON CONFLICT (member_kind, member_id, database_id) DO NOTHING
              `
            }
            yield* sql`
              INSERT INTO relay_metadata (key, value)
              VALUES (${DATABASE_CONNECTION_RECOVERY_KEY}, '1')
            `
          })
        )
      ),
    importDatabaseConnections: (connections) =>
      run(
        "import_database_connections",
        sql.withTransaction(
          Effect.gen(function* () {
            let imported = 0
            for (const connection of connections) {
              // A pair someone chose since stays as they left it.
              const rows = yield* sql<{ memberId: string }>`
                INSERT INTO relay_database_connections (
                  member_kind, member_id, database_id, relay_id
                )
                SELECT ${connection.memberKind}, ${connection.memberId},
                       ${connection.databaseId}, ${connection.relayId}
                WHERE NOT EXISTS (
                  SELECT 1 FROM relay_database_connection_choices
                  WHERE member_kind = ${connection.memberKind}
                    AND member_id = ${connection.memberId}
                    AND database_id = ${connection.databaseId}
                )
                ON CONFLICT (member_kind, member_id, database_id) DO NOTHING
                RETURNING member_id AS memberId
              `
              imported += rows.length
            }
            return imported
          })
        )
      ),
    deleteMemberDatabaseConnections: (member) =>
      run(
        "delete_member_database_connections",
        sql.withTransaction(
          Effect.gen(function* () {
            for (const table of [
              "relay_database_connections",
              "relay_database_connection_choices",
            ]) {
              yield* sql`
                DELETE FROM ${sql(table)}
                WHERE member_kind = ${member.kind} AND member_id = ${member.id}
              `
            }
          })
        )
      ),
    deleteDatabaseConnections: (relayId, databaseId) =>
      run(
        "delete_database_connections",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_database_connections
              WHERE (relay_id = ${relayId} AND database_id = ${databaseId})
                 OR (member_kind = 'database' AND member_id = ${databaseId})
            `
            yield* sql`
              DELETE FROM relay_database_connection_choices
              WHERE database_id = ${databaseId}
                 OR (member_kind = 'database' AND member_id = ${databaseId})
            `
          })
        )
      ),
    startOperation: (input) =>
      run(
        "start_operation",
        sql.withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectOperation(
              input.clientId,
              input.operationId
            )
            if (existing) return existing
            yield* sql`
              INSERT INTO relay_operations (
                client_id, operation_id, operation, payload_sha256, status,
                started_at
              ) VALUES (
                ${input.clientId},
                ${input.operationId},
                ${input.operation},
                ${input.payloadSha256},
                'running',
                ${input.startedAt}
              )
            `
            return null
          })
        )
      ),
    finishOperation: (input) =>
      run(
        "finish_operation",
        sql`
          UPDATE relay_operations
          SET status = ${input.status},
              error_code = ${input.errorCode},
              error_message = ${input.errorMessage},
              retryable = ${input.retryable ? 1 : 0},
              finished_at = ${input.finishedAt}
          WHERE client_id = ${input.clientId}
            AND operation_id = ${input.operationId}
        `.pipe(Effect.asVoid)
      ),
    getOperation: (clientId, operationId) =>
      run("get_operation", selectOperation(clientId, operationId)),
    interruptRunningOperations: (now) =>
      run(
        "interrupt_running_operations",
        sql`
          UPDATE relay_operations
          SET status = 'interrupted', finished_at = ${now}
          WHERE status = 'running'
        `.pipe(Effect.asVoid)
      ),
    pruneOperations: (finishedBefore) =>
      run(
        "prune_operations",
        sql`
          DELETE FROM relay_operations
          WHERE status <> 'running' AND started_at < ${finishedBefore}
        `.pipe(Effect.asVoid)
      ),
    operationJournalId: () =>
      run(
        "operation_journal_id",
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO relay_metadata (key, value)
            VALUES (${OPERATION_JOURNAL_METADATA_KEY}, ${randomUUID()})
            ON CONFLICT (key) DO NOTHING
          `
          const rows = yield* sql<{ value: string }>`
            SELECT value FROM relay_metadata
            WHERE key = ${OPERATION_JOURNAL_METADATA_KEY}
          `
          return rows[0]!.value
        })
      ),
    listPauseHolds: () =>
      run(
        "list_pause_holds",
        sql<{ clientId: string }>`
          SELECT client_id AS clientId FROM relay_pause_holds
        `.pipe(Effect.map((rows) => rows.map((row) => row.clientId)))
      ),
    setPauseHold: (clientId, paused, now) =>
      run(
        "set_pause_hold",
        (paused
          ? // Only while the Hearth is still paired: a pause that raced its
            // revocation leaves no hold behind that nobody could lift.
            sql`
              INSERT INTO relay_pause_holds (client_id, paused_at)
              SELECT ${clientId}, ${now}
              WHERE EXISTS (
                SELECT 1 FROM relay_clients
                WHERE id = ${clientId} AND revoked_at IS NULL
              )
              ON CONFLICT (client_id) DO NOTHING
            `
          : sql`DELETE FROM relay_pause_holds WHERE client_id = ${clientId}`
        ).pipe(Effect.asVoid)
      ),
    listResourceFreezes: () =>
      run(
        "list_resource_freezes",
        sql<RelayResourceFreezeRecord & { readonly undo: string }>`
          SELECT kind, resource_id AS id, deletion_id AS deletionId, undo
            FROM relay_resource_freezes
        `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              ...row,
              undo: JSON.parse(row.undo) as RelayResourceFreezeUndo,
            }))
          )
        )
      ),
    setResourceFreezeUndo: (freeze, undo) =>
      run(
        "set_resource_freeze_undo",
        sql`
          UPDATE relay_resource_freezes SET undo = ${JSON.stringify(undo)}
           WHERE kind = ${freeze.kind} AND resource_id = ${freeze.id}
             AND deletion_id = ${freeze.deletionId}
        `.pipe(Effect.asVoid)
      ),
    freezeResource: (freeze, now) =>
      run(
        "freeze_resource",
        sql`
          INSERT INTO relay_resource_freezes
            (kind, resource_id, deletion_id, frozen_at)
          VALUES (${freeze.kind}, ${freeze.id}, ${freeze.deletionId}, ${now})
          ON CONFLICT (kind, resource_id) DO NOTHING
        `.pipe(
          Effect.andThen(
            sql<{ deletionId: string }>`
              SELECT deletion_id AS deletionId FROM relay_resource_freezes
               WHERE kind = ${freeze.kind} AND resource_id = ${freeze.id}
            `
          ),
          Effect.map((rows) => rows[0]?.deletionId ?? freeze.deletionId)
        )
      ),
    unfreezeResource: (freeze) =>
      run(
        "unfreeze_resource",
        sql`
          DELETE FROM relay_resource_freezes
           WHERE kind = ${freeze.kind} AND resource_id = ${freeze.id}
             AND deletion_id = ${freeze.deletionId}
        `.pipe(Effect.asVoid)
      ),
    forgetResourceFreeze: (kind, id) =>
      run(
        "forget_resource_freeze",
        sql`
          DELETE FROM relay_resource_freezes
           WHERE kind = ${kind} AND resource_id = ${id}
        `.pipe(Effect.asVoid)
      ),
    recordDockerCleanup: (input, now) =>
      run(
        "record_docker_cleanup",
        sql`
          INSERT INTO relay_docker_cleanups
            (container_id, owner_kind, owner_id, reason, volumes, error,
             failures, first_failed_at)
          VALUES (${input.containerId}, ${input.owner?.kind ?? null},
                  ${input.owner?.id ?? null}, ${input.reason},
                  ${input.volumes ? 1 : 0}, ${input.error}, 1, ${now})
          ON CONFLICT (container_id) DO UPDATE SET
            error = excluded.error,
            failures = relay_docker_cleanups.failures + 1
        `.pipe(Effect.asVoid)
      ),
    listDockerCleanups: () =>
      run(
        "list_docker_cleanups",
        sql<{
          readonly containerId: string
          readonly ownerKind: RelayDockerCleanupOwner["kind"] | null
          readonly ownerId: string | null
          readonly reason: string
          readonly volumes: number
          readonly error: string
          readonly failures: number
          readonly firstFailedAt: number
        }>`
          SELECT container_id AS containerId, owner_kind AS ownerKind,
                 owner_id AS ownerId, reason, volumes, error, failures,
                 first_failed_at AS firstFailedAt
            FROM relay_docker_cleanups
           ORDER BY first_failed_at
        `.pipe(
          Effect.map((rows) =>
            rows.map(
              ({
                ownerId,
                ownerKind,
                volumes,
                ...row
              }): RelayDockerCleanupRecord => ({
                ...row,
                volumes: volumes === 1,
                owner:
                  ownerKind && ownerId
                    ? { id: ownerId, kind: ownerKind }
                    : null,
              })
            )
          )
        )
      ),
    recordAppDeploymentImages: (input) =>
      run(
        "record_app_deployment_images",
        sql.withTransaction(
          Effect.forEach(
            input.imageIds,
            (imageId) => sql`
              INSERT OR IGNORE INTO relay_app_deployment_images
                (app_id, deployment_id, image_id, finished_at, failed)
              VALUES (${input.appId}, ${input.deploymentId}, ${imageId},
                      ${input.finishedAt}, ${input.failed})
            `,
            { discard: true }
          )
        )
      ),
    listAppDeploymentImages: () =>
      run(
        "list_app_deployment_images",
        sql<RelayAppDeploymentImage>`
          SELECT app_id AS appId, deployment_id AS deploymentId,
                 image_id AS imageId, finished_at AS finishedAt, failed
            FROM relay_app_deployment_images
        `
      ),
    noteDockerImagesUsed: (images, now) =>
      run(
        "note_docker_images_used",
        sql.withTransaction(
          Effect.forEach(
            images,
            (image) => sql`
              INSERT INTO relay_docker_images (image_id, owner, last_used_at)
              VALUES (${image.imageId}, ${image.owner}, ${now})
              ON CONFLICT (image_id) DO UPDATE SET
                owner = excluded.owner,
                last_used_at = excluded.last_used_at
            `,
            { discard: true }
          )
        )
      ),
    listDockerImages: () =>
      run(
        "list_docker_images",
        sql<RelayDockerImageRecord>`
          SELECT image_id AS imageId, owner, last_used_at AS lastUsedAt
            FROM relay_docker_images
        `
      ),
    forgetDockerImage: (imageId) =>
      run(
        "forget_docker_image",
        sql`
          DELETE FROM relay_docker_images WHERE image_id = ${imageId}
        `.pipe(Effect.asVoid)
      ),
    forgetAppDeploymentImages: (appId, deploymentIds) =>
      run(
        "forget_app_deployment_images",
        deploymentIds === null
          ? sql`
              DELETE FROM relay_app_deployment_images WHERE app_id = ${appId}
            `.pipe(Effect.asVoid)
          : deploymentIds.length === 0
            ? Effect.void
            : sql`
                DELETE FROM relay_app_deployment_images
                 WHERE app_id = ${appId}
                   AND deployment_id IN ${sql.in(deploymentIds)}
              `.pipe(Effect.asVoid)
      ),
    forgetDockerCleanup: (containerId) =>
      run(
        "forget_docker_cleanup",
        sql`
          DELETE FROM relay_docker_cleanups WHERE container_id = ${containerId}
        `.pipe(Effect.asVoid)
      ),
    appendAudit: (input) =>
      run(
        "append_audit",
        sql`
          INSERT INTO relay_audit (
            id, event, client_id, request_id, details_json, occurred_at
          ) VALUES (
            ${input.id},
            ${input.event},
            ${input.clientId},
            ${input.requestId},
            ${JSON.stringify(input.details)},
            ${input.occurredAt}
          )
        `.pipe(Effect.asVoid)
      ),
    createInvitation: (input) =>
      run(
        "create_invitation",
        sql`
          INSERT INTO relay_invitations (
            id, token_hash, role, actions_json, created_at, expires_at,
            client_id
          ) VALUES (
            ${input.id},
            ${input.tokenHash},
            ${input.role},
            ${JSON.stringify(input.actions)},
            ${input.createdAt},
            ${input.expiresAt},
            ${input.clientId ?? null}
          )
        `.pipe(Effect.asVoid)
      ),
    enqueueBackupTask: (input, now) =>
      run("enqueue_backup_task", sql.withTransaction(enqueueTask(input, now))),
    takeScheduledBackups: (inputs, dueAt, now) =>
      run(
        "take_scheduled_backups",
        sql.withTransaction(
          Effect.gen(function* () {
            // Asked again, as each target of a batch asks, or after a
            // restart: what it queued itself is still its own, and a batch
            // is queued whole.
            const own = yield* Effect.forEach(inputs, ({ taskId }) =>
              backupTasks({ taskId }).pipe(
                Effect.map((found) => found.length > 0)
              )
            )
            const shared =
              own.includes(true) && inputs.some(({ batch }) => batch)
                ? []
                : sharedBackups(inputs, yield* backupsSince(inputs, dueAt))
            return yield* Effect.forEach(inputs, (input, index) => {
              const task = own[index] ? null : shared[index]
              return task ? Effect.succeed(task) : enqueueTask(input, now)
            })
          })
        )
      ),
    claimNextBackupTask: (now) =>
      run(
        "claim_next_backup_task",
        sql.withTransaction(
          Effect.gen(function* () {
            while (true) {
              const rows = yield* sql<{ inputJson: string; taskId: string }>`
                SELECT task_id AS taskId, input_json AS inputJson
                FROM relay_backup_tasks
                WHERE status = 'queued' AND input_refresh_required = 0
                  -- A prune waits while deletes are queued, so a batch of
                  -- them shares one; other work keeps its place in line.
                  AND (
                    kind <> 'prune'
                    OR NOT EXISTS (
                      SELECT 1
                      FROM relay_backup_tasks AS deletion
                      WHERE deletion.kind = 'delete'
                        AND deletion.status = 'queued'
                        AND deletion.input_refresh_required = 0
                    )
                  )
                ORDER BY created_at ASC, task_id ASC
                LIMIT 1
              `
              const row = rows[0]
              if (!row) return null
              const decoded = yield* backupTasks({ taskId: row.taskId }).pipe(
                Effect.result
              )
              const task = Result.isSuccess(decoded)
                ? (decoded.success[0] ?? null)
                : null
              if (!task) {
                // A row the current schema cannot decode must not stall the
                // whole queue: fail it terminally and claim the next task.
                yield* sql`
                  UPDATE relay_backup_tasks
                  SET status = 'failed',
                      input_json = ${scrubBackupTaskInputJson(row.inputJson)},
                      result_json = NULL,
                      current_artifact_id = NULL,
                      error = ${UNPARSEABLE_BACKUP_TASK_ERROR},
                      finished_at = ${now},
                      updated_at = ${now}
                  WHERE task_id = ${row.taskId}
                `
                continue
              }
              yield* sql`
                UPDATE relay_backup_tasks
                SET status = 'running',
                    started_at = COALESCE(started_at, ${now}),
                    updated_at = ${now},
                    error = NULL,
                    error_code = NULL,
                    phase = 'preparing',
                    current_artifact_id = NULL,
                    current_path = NULL,
                    finished_at = NULL
                WHERE task_id = ${row.taskId}
                  AND status = 'queued'
                  AND input_refresh_required = 0
              `
              return (yield* backupTasks({ taskId: row.taskId }))[0] ?? null
            }
          })
        )
      ),
    claimBatchBackupTasks: (batchId, now) =>
      run(
        "claim_batch_backup_tasks",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ taskId: string }>`
              SELECT task_id AS taskId
              FROM relay_backup_tasks
              WHERE status = 'queued' AND input_refresh_required = 0
                AND kind = 'create'
                AND json_extract(input_json, '$.batch.id') = ${batchId}
              ORDER BY created_at ASC, task_id ASC
            `
            const claimed: Array<RelayBackupTask> = []
            for (const row of rows) {
              yield* sql`
                UPDATE relay_backup_tasks
                SET status = 'running',
                    started_at = COALESCE(started_at, ${now}),
                    updated_at = ${now},
                    error = NULL,
                    error_code = NULL,
                    phase = 'preparing',
                    current_artifact_id = NULL,
                    current_path = NULL,
                    finished_at = NULL
                WHERE task_id = ${row.taskId} AND status = 'queued'
              `
              const task = yield* backupTasks({ taskId: row.taskId }).pipe(
                Effect.map((tasks) => tasks[0] ?? null),
                Effect.orElseSucceed(() => null)
              )
              if (task) claimed.push(task)
            }
            return claimed
          })
        )
      ),
    batchHoldsDatabase: (batchId) =>
      run(
        "batch_holds_database",
        sql<{ found: number }>`
          SELECT 1 AS found
          FROM relay_backup_tasks
          WHERE kind = 'create'
            AND json_extract(input_json, '$.batch.id') = ${batchId}
            AND json_extract(input_json, '$.target.kind') = 'database'
          LIMIT 1
        `.pipe(Effect.map((rows) => rows.length > 0))
      ),
    returnBackupTask: (taskId, now) =>
      run(
        "return_backup_task",
        sql<{ taskId: string }>`
          UPDATE relay_backup_tasks
          SET status = 'queued',
              phase = NULL,
              updated_at = ${now}
          WHERE task_id = ${taskId} AND status = 'running'
          RETURNING task_id AS taskId
        `.pipe(Effect.map((rows) => rows.length > 0))
      ),
    getBackupTask: (taskId) =>
      run(
        "get_backup_task",
        backupTasks({ taskId }).pipe(Effect.map((tasks) => tasks[0] ?? null))
      ),
    backupTaskPage: (query) => run("backup_task_page", backupTaskPage(query)),
    // Exports keep their own rule: only the latest for each backup stays.
    // Restores are rare, and one that failed partway may still be finished
    // by hand later, recording its result on its row.
    pruneBackupJournal: (now) =>
      run(
        "prune_backup_journal",
        sql`
          DELETE FROM relay_backup_tasks
          WHERE status IN ('succeeded', 'failed', 'cancelled')
            AND kind IN ('create', 'delete', 'prune')
            AND updated_at < ${now - backupJournalKeepMs}
            AND task_id NOT IN (
              SELECT task_id FROM relay_backup_tasks
              WHERE status IN ('succeeded', 'failed', 'cancelled')
                AND kind IN ('create', 'delete', 'prune')
              ORDER BY updated_at DESC, task_id DESC
              LIMIT ${backupJournalKeepLatest}
            )
        `.pipe(Effect.asVoid)
      ),
    updateBackupTaskProgress: (
      taskId,
      bytesCompleted,
      bytesTotal,
      phase,
      currentPath,
      currentArtifactId,
      now
    ) =>
      runUntraced(
        "update_backup_task_progress",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ taskId: string }>`
              SELECT task_id AS taskId
              FROM relay_backup_tasks
              WHERE task_id = ${taskId} AND status = 'running'
              LIMIT 1
            `
            if (!rows[0]) return false
            yield* sql`
              UPDATE relay_backup_tasks
              SET bytes_completed = ${bytesCompleted},
                  bytes_total = ${bytesTotal},
                  phase = ${phase},
                  current_artifact_id = ${currentArtifactId},
                  current_path = ${currentPath?.slice(0, 2_048) ?? null},
                  updated_at = ${now}
              WHERE task_id = ${taskId} AND status = 'running'
                AND (
                  bytes_completed <> ${bytesCompleted}
                  OR bytes_total IS NOT ${bytesTotal}
                  OR phase IS NOT ${phase}
                  OR current_artifact_id IS NOT ${currentArtifactId}
                  OR current_path IS NOT ${currentPath?.slice(0, 2_048) ?? null}
                )
            `
            return true
          })
        )
      ),
    updateBackupTaskOperationProgress: (
      taskId,
      currentArtifactId,
      result,
      now
    ) =>
      run(
        "update_backup_task_operation_progress",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ taskId: string }>`
              SELECT task_id AS taskId
              FROM relay_backup_tasks
              WHERE task_id = ${taskId} AND kind = 'delete'
                AND status = 'running'
              LIMIT 1
            `
            if (!rows[0]) return false
            const resultJson = JSON.stringify(result)
            yield* sql`
              UPDATE relay_backup_tasks
              SET current_artifact_id = ${currentArtifactId},
                  result_json = ${resultJson},
                  updated_at = ${now}
              WHERE task_id = ${taskId} AND kind = 'delete'
                AND status = 'running'
                AND (
                  current_artifact_id IS NOT ${currentArtifactId}
                  OR result_json IS NOT ${resultJson}
                )
            `
            return true
          })
        )
      ),
    cancelBackupTask: (
      taskId,
      now,
      reason = "Cancelled by user",
      errorCode = null,
      expected
    ) =>
      run(
        "cancel_backup_task",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{
              backupId: string
              inputJson: string
              taskId: string
            }>`
              SELECT task_id AS taskId, backup_id AS backupId,
                     input_json AS inputJson
              FROM relay_backup_tasks
              WHERE task_id = ${taskId}
                AND kind = 'create'
                AND status IN ('queued', 'running')
              LIMIT 1
            `
            if (!rows[0]) return false
            // Another task under the ID Hearth named is left alone.
            if (expected) {
              const target = fallbackBackupTarget(
                parseBackupTaskInputJson(rows[0].inputJson)
              )
              if (
                rows[0].backupId !== expected.backupId ||
                target.id !== expected.target.id ||
                target.kind !== expected.target.kind
              ) {
                return false
              }
            }
            yield* sql`
              UPDATE relay_backup_tasks
              SET status = 'cancelled',
                  input_json = ${scrubBackupTaskInputJson(rows[0].inputJson)},
                  result_json = NULL,
                  current_artifact_id = NULL,
                  error = ${reason.slice(0, 2_048)},
                  error_code = ${errorCode},
                  finished_at = ${now},
                  updated_at = ${now}
              WHERE task_id = ${taskId}
                AND kind = 'create'
                AND status IN ('queued', 'running')
            `
            return true
          })
        )
      ),
    completeBackupTask: (taskId, result, now, prune) =>
      run(
        "complete_backup_task",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ inputJson: string; taskId: string }>`
              SELECT task_id AS taskId, input_json AS inputJson
              FROM relay_backup_tasks
              WHERE task_id = ${taskId} AND status = 'running'
              LIMIT 1
            `
            if (!rows[0]) return false
            const bytes = "bytes" in result ? result.bytes : 0
            yield* sql`
              UPDATE relay_backup_tasks
              SET status = 'succeeded',
                  input_json = ${scrubBackupTaskInputJson(rows[0].inputJson)},
                  result_json = ${JSON.stringify(result)},
                  bytes_completed = ${bytes},
                  bytes_total = ${bytes},
                  error = NULL,
                  error_code = NULL,
                  phase = NULL,
                  current_artifact_id = NULL,
                  current_path = NULL,
                  finished_at = ${now},
                  updated_at = ${now}
              WHERE task_id = ${taskId} AND status = 'running'
            `
            yield* pruneSupersededExportTasks()
            if (prune) yield* insertBackupPrune(prune, now)
            return true
          })
        )
      ),
    completeRecoveredRestore: (taskId, now, warning) =>
      run(
        "complete_recovered_restore",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ inputJson: string; status: string }>`
              SELECT input_json AS inputJson, status
              FROM relay_backup_tasks
              WHERE task_id = ${taskId} AND kind = 'restore'
                AND status IN ('running', 'failed')
              LIMIT 1
            `
            const row = rows[0]
            if (!row) return false
            const result = {
              warnings: [
                warning ??
                  (row.status === "failed"
                    ? "Finished after the Relay restarted"
                    : "Restore completed during Relay recovery"),
              ],
            }
            yield* sql`
              UPDATE relay_backup_tasks
              SET status = 'succeeded',
                  input_json = ${scrubBackupTaskInputJson(row.inputJson)},
                  result_json = ${JSON.stringify(result)},
                  error = NULL,
                  error_code = NULL,
                  phase = NULL,
                  current_artifact_id = NULL,
                  current_path = NULL,
                  finished_at = ${now},
                  updated_at = ${now}
              WHERE task_id = ${taskId} AND kind = 'restore'
                AND status IN ('running', 'failed')
            `
            return true
          })
        )
      ),
    scheduleBackupPrune: (prune, now) =>
      run(
        "schedule_backup_prune",
        sql.withTransaction(insertBackupPrune(prune, now))
      ),
    failBackupTask: (taskId, error, now, errorCode = null) =>
      run(
        "fail_backup_task",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ inputJson: string; taskId: string }>`
              SELECT task_id AS taskId, input_json AS inputJson
              FROM relay_backup_tasks
              WHERE task_id = ${taskId}
                AND status IN ('queued', 'running')
              LIMIT 1
            `
            if (!rows[0]) return false
            yield* sql`
              UPDATE relay_backup_tasks
              SET status = 'failed',
                  input_json = ${scrubBackupTaskInputJson(rows[0].inputJson)},
                  result_json = NULL,
                  current_artifact_id = NULL,
                  error = ${error.slice(0, 4_096)},
                  error_code = ${errorCode},
                  finished_at = ${now},
                  updated_at = ${now}
              WHERE task_id = ${taskId}
                AND status IN ('queued', 'running')
            `
            return true
          })
        )
      ),
    requeueInterruptedBackupTasks: (now) =>
      run(
        "requeue_interrupted_backup_tasks",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count
              FROM relay_backup_tasks
              WHERE status = 'running'
            `
            const count = rows[0]?.count ?? 0
            if (count === 0) return 0
            yield* sql`
              UPDATE relay_backup_tasks
              SET status = 'queued',
                  input_refresh_required = CASE
                    WHEN (
                      json_extract(input_json, '$.destination.kind') = 's3'
                      AND json_extract(input_json, '$.destination.uploadUrl')
                        IS NOT NULL
                    )
                      OR EXISTS (
                        SELECT 1
                        FROM json_each(input_json, '$.replicas')
                        WHERE json_extract(value, '$.kind') = 's3'
                          AND json_extract(value, '$.uploadUrl') IS NOT NULL
                      )
                    THEN 1
                    ELSE 0
                  END,
                  finished_at = NULL,
                  result_json = NULL,
                  bytes_completed = 0,
                  bytes_total = NULL,
                  phase = NULL,
                  current_artifact_id = NULL,
                  current_path = NULL,
                  updated_at = ${now},
                  error = 'Relay restarted before the task completed'
              WHERE status = 'running' AND kind IN ('create', 'delete', 'export', 'prune')
            `
            const restores = yield* sql<{ inputJson: string; taskId: string }>`
              SELECT task_id AS taskId, input_json AS inputJson
              FROM relay_backup_tasks
              WHERE status = 'running' AND kind = 'restore'
            `
            for (const restore of restores) {
              yield* sql`
                UPDATE relay_backup_tasks
                SET status = 'failed',
                    input_json = ${scrubBackupTaskInputJson(restore.inputJson)},
                    current_artifact_id = NULL,
                    updated_at = ${now},
                    finished_at = ${now},
                    error = 'Relay restarted during a non-repeatable task; inspect the target before retrying'
                WHERE task_id = ${restore.taskId} AND status = 'running'
              `
            }
            yield* pruneSupersededExportTasks()
            return count
          })
        )
      ),
    enqueueProvisioningJob: (input, now) =>
      run(
        "enqueue_provisioning_job",
        sql.withTransaction(
          Effect.gen(function* () {
            const sameRequest = (job: RelayProvisioningJob) =>
              job.kind === input.kind &&
              job.instanceId === input.instanceId &&
              JSON.stringify(job.input) === JSON.stringify(input.input)
            const existing = (yield* provisioningJobs({
              idempotencyKey: input.idempotencyKey,
            }))[0]
            if (existing) {
              // A key names one request for one instance: the same key for
              // another is another request, never the first one's job.
              if (!sameRequest(existing)) {
                return yield* provisioningConflict()
              }
              return existing
            }
            // A job kept under the key's earlier form, before Hearth scoped
            // game servers' keys to who asked: the instance Hearth reserved
            // for the request finds it, and the same request takes it over
            // under its key now.
            const kept = (yield* provisioningJobs({
              instanceId: input.instanceId,
            }))[0]
            if (kept) {
              if (!sameRequest(kept)) {
                return yield* provisioningConflict()
              }
              yield* sql`
                UPDATE relay_instance_provisioning_jobs
                SET idempotency_key = ${input.idempotencyKey}
                WHERE instance_id = ${input.instanceId}
              `
              return { ...kept, idempotencyKey: input.idempotencyKey }
            }
            yield* sql`
              INSERT INTO relay_instance_provisioning_jobs (
                instance_id, kind, idempotency_key, status, input_json,
                placeholder_json, created_at, updated_at
              ) VALUES (
                ${input.instanceId},
                ${input.kind},
                ${input.idempotencyKey},
                'awaiting_claim',
                ${JSON.stringify(input.input)},
                ${JSON.stringify(input.placeholder)},
                ${now},
                ${now}
              )
            `
            const created = (yield* provisioningJobs({
              instanceId: input.instanceId,
            }))[0]
            return yield* created
              ? Effect.succeed(created)
              : Effect.fail(new Error("Provisioning job was not persisted"))
          })
        )
      ).pipe(
        // Refusing a request answers it; the store itself didn't fail.
        Effect.catchIf(
          (error) => error.cause instanceof ProvisioningConflictError,
          (error) => Effect.fail(error.cause as ProvisioningConflictError)
        )
      ),
    claimProvisioningJob: (kind, instanceId, now) =>
      run(
        "claim_provisioning_job",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE relay_instance_provisioning_jobs
              SET status = 'queued', updated_at = ${now}, error = NULL
              WHERE instance_id = ${instanceId}
                AND kind = ${kind}
                AND status = 'awaiting_claim'
            `
            const job = (yield* provisioningJobs({ instanceId }))[0]
            return job?.kind === kind ? job : null
          })
        )
      ),
    claimNextProvisioningJob: (now) =>
      run(
        "claim_next_provisioning_job",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ instanceId: string }>`
              UPDATE relay_instance_provisioning_jobs
              SET status = 'running',
                  attempt = attempt + 1,
                  updated_at = ${now},
                  error = NULL
              WHERE instance_id = (
                SELECT instance_id
                FROM relay_instance_provisioning_jobs
                WHERE status = 'queued'
                ORDER BY created_at ASC, instance_id ASC
                LIMIT 1
              )
                AND status = 'queued'
              RETURNING instance_id AS instanceId
            `
            const instanceId = rows[0]?.instanceId
            if (!instanceId) return null
            return (yield* provisioningJobs({ instanceId }))[0] ?? null
          })
        )
      ),
    cancelProvisioningJob: (kind, instanceId) =>
      run(
        "cancel_provisioning_job",
        Effect.gen(function* () {
          const rows = yield* sql<{ instanceId: string }>`
            DELETE FROM relay_instance_provisioning_jobs
            WHERE instance_id = ${instanceId}
              AND kind = ${kind}
              AND status IN ('awaiting_claim', 'queued', 'failed')
            RETURNING instance_id AS instanceId
          `
          return rows.length > 0
        })
      ),
    withdrawProvisioningJob: (kind, instanceId, error, placeholder, now) =>
      run(
        "withdraw_provisioning_job",
        Effect.gen(function* () {
          yield* sql`
            UPDATE relay_instance_provisioning_jobs
            SET status = 'failed',
                placeholder_json = ${JSON.stringify(placeholder)},
                error = ${error.slice(0, 2_048)},
                updated_at = ${now}
            WHERE instance_id = ${instanceId}
              AND kind = ${kind}
              AND status IN ('awaiting_claim', 'queued')
          `
          const rows = yield* sql<{ instanceId: string }>`
            SELECT instance_id AS instanceId
            FROM relay_instance_provisioning_jobs
            WHERE instance_id = ${instanceId}
              AND kind = ${kind}
              AND status = 'failed'
          `
          return rows.length > 0
        })
      ),
    failProvisioningJob: (instanceId, error, placeholder, now) =>
      run(
        "fail_provisioning_job",
        Effect.gen(function* () {
          const rows = yield* sql<{ instanceId: string }>`
            SELECT instance_id AS instanceId
            FROM relay_instance_provisioning_jobs
            WHERE instance_id = ${instanceId}
              AND status IN ('queued', 'running')
            LIMIT 1
          `
          if (!rows[0]) return false
          yield* sql`
            UPDATE relay_instance_provisioning_jobs
            SET status = 'failed',
                placeholder_json = ${JSON.stringify(placeholder)},
                error = ${error.slice(0, 2_048)},
                updated_at = ${now}
            WHERE instance_id = ${instanceId}
              AND status IN ('queued', 'running')
          `
          return true
        })
      ),
    completeProvisioningJob: (instanceId) =>
      run(
        "complete_provisioning_job",
        Effect.gen(function* () {
          const rows = yield* sql<{ instanceId: string }>`
            SELECT instance_id AS instanceId
            FROM relay_instance_provisioning_jobs
            WHERE instance_id = ${instanceId} AND status = 'running'
            LIMIT 1
          `
          if (!rows[0]) return false
          yield* sql`
            DELETE FROM relay_instance_provisioning_jobs
            WHERE instance_id = ${instanceId} AND status = 'running'
          `
          return true
        })
      ),
    getProvisioningJob: (instanceId) =>
      run(
        "get_provisioning_job",
        provisioningJobs({ instanceId }).pipe(
          Effect.map((jobs) => jobs[0] ?? null)
        )
      ),
    listProvisioningJobs: () =>
      run("list_provisioning_jobs", provisioningJobs(undefined)),
    updateProvisioningJobPlaceholder: (instanceId, placeholder, now) =>
      run(
        "update_provisioning_job_placeholder",
        Effect.gen(function* () {
          const rows = yield* sql<{ instanceId: string }>`
            SELECT instance_id AS instanceId
            FROM relay_instance_provisioning_jobs
            WHERE instance_id = ${instanceId}
              AND status IN ('awaiting_claim', 'queued', 'running')
            LIMIT 1
          `
          if (!rows[0]) return false
          yield* sql`
            UPDATE relay_instance_provisioning_jobs
            SET placeholder_json = ${JSON.stringify(placeholder)},
                updated_at = ${now}
            WHERE instance_id = ${instanceId}
              AND status IN ('awaiting_claim', 'queued', 'running')
          `
          return true
        })
      ),
    returnProvisioningJob: (instanceId, now) =>
      run(
        "return_provisioning_job",
        sql<{ instanceId: string }>`
          UPDATE relay_instance_provisioning_jobs
          SET status = 'queued',
              attempt = attempt - 1,
              updated_at = ${now}
          WHERE instance_id = ${instanceId} AND status = 'running'
          RETURNING instance_id AS instanceId
        `.pipe(Effect.map((rows) => rows.length > 0))
      ),
    requeueInterruptedProvisioningJobs: (now) =>
      run(
        "requeue_interrupted_provisioning_jobs",
        Effect.gen(function* () {
          const rows = yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count
            FROM relay_instance_provisioning_jobs
            WHERE status = 'running'
          `
          const count = rows[0]?.count ?? 0
          if (count === 0) return 0
          const error = "Relay restarted before provisioning completed"
          yield* sql`
            UPDATE relay_instance_provisioning_jobs
            SET status = 'failed',
                error = ${error},
                placeholder_json = json_set(
                  placeholder_json,
                  '$.observedState', 'failed',
                  '$.status', 'Provisioning failed',
                  '$.provisioning.failedPhase',
                    CASE json_extract(
                      placeholder_json,
                      '$.provisioning.phase'
                    )
                      WHEN 'preparing' THEN 'preparing'
                      WHEN 'pulling_image' THEN 'pulling_image'
                      WHEN 'creating_container' THEN 'creating_container'
                      WHEN 'finalizing' THEN 'finalizing'
                      ELSE 'preparing'
                    END,
                  '$.provisioning.phase', 'failed',
                  '$.provisioning.error', ${error}
                ),
                updated_at = ${now}
            WHERE status = 'running'
          `
          return count
        })
      ),
    findActiveInvitation: (invitationId, now) =>
      run(
        "find_active_invitation",
        Effect.gen(function* () {
          const rows = yield* sql<Record<string, unknown>>`
            SELECT
              id,
              role,
              token_hash AS tokenHash,
              actions_json AS actionsJson,
              client_id AS clientId,
              created_at AS createdAt,
              expires_at AS expiresAt
            FROM relay_invitations
            WHERE id = ${invitationId}
              AND consumed_at IS NULL
              AND revoked_at IS NULL
              AND expires_at > ${now}
            LIMIT 1
          `
          const decoded = yield* decodeInvitationRows(rows)
          const invitation = decoded[0]
          if (!invitation) return null
          return {
            actions: yield* decodeJsonStringArray(invitation.actionsJson),
            clientId: invitation.clientId,
            createdAt: invitation.createdAt,
            expiresAt: invitation.expiresAt,
            id: invitation.id,
            role: invitation.role,
            tokenHash: invitation.tokenHash,
          } satisfies RelayInvitation
        })
      ),
    findClientByPublicKey: (publicKey) =>
      run("find_client_by_public_key", findClientByPublicKey(publicKey)),
    findClientById: (clientId) =>
      run("find_client_by_id", findClientById(clientId)),
    browserAuthority: (query) =>
      run(
        "browser_authority",
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const generations = yield* sql<{ generation: number }>`
            SELECT generation
            FROM relay_browser_issuer_generations
            WHERE issuer = ${query.issuer}
            LIMIT 1
          `
          const floors = yield* sql<{ minimumRevision: number | null }>`
            SELECT MAX(minimum_revision) AS minimumRevision
            FROM relay_browser_authorization_floors
            WHERE issuer = ${query.issuer}
              AND subject = ${query.subject}
              -- Past it, no capability from before the revision is left to
              -- refuse, and a Hearth restored since may be behind it.
              AND updated_at > ${now - BROWSER_AUTHORIZATION_FLOOR_RETENTION_MS}
              AND (
                (scope_kind = 'subject_relay' AND scope_id = '')
                -- Instance floors never have an empty ID, so '' matches none.
                OR (
                  scope_kind = 'instance'
                  AND scope_id = ${query.instanceId ?? ""}
                )
                OR (
                  scope_kind = 'login_session'
                  AND scope_id = ${query.loginSessionId}
                )
              )
          `
          return {
            issuerGeneration: generations[0]?.generation ?? 0,
            minimumRevision: floors[0]?.minimumRevision ?? 0,
          }
        })
      ),
    reviseBrowserAuthorization: (issuer, items, minimumIssuerGeneration, now) =>
      run(
        "revise_browser_authorization",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_browser_authorization_floors
              WHERE updated_at <= ${now - BROWSER_AUTHORIZATION_FLOOR_RETENTION_MS}
            `
            if (minimumIssuerGeneration !== undefined) {
              yield* sql`
                INSERT INTO relay_browser_issuer_generations (
                  issuer, generation, updated_at
                ) VALUES (
                  ${issuer}, ${minimumIssuerGeneration}, ${now}
                )
                ON CONFLICT (issuer) DO UPDATE SET
                  generation = MAX(generation, excluded.generation),
                  updated_at = excluded.updated_at
              `
            }
            const persisted: Array<RelayBrowserAuthorizationRevision> = []
            for (const item of items) {
              const scopeId = browserScopeId(item.scope)
              yield* sql`
                INSERT INTO relay_browser_authorization_floors (
                  issuer, subject, scope_kind, scope_id,
                  minimum_revision, updated_at
                ) VALUES (
                  ${issuer}, ${item.subject}, ${item.scope.kind}, ${scopeId},
                  ${item.minimumRevision}, ${now}
                )
                ON CONFLICT (issuer, subject, scope_kind, scope_id)
                DO UPDATE SET
                  minimum_revision = MAX(
                    minimum_revision,
                    excluded.minimum_revision
                  ),
                  updated_at = excluded.updated_at
              `
              const rows = yield* sql<{ minimumRevision: number }>`
                SELECT minimum_revision AS minimumRevision
                FROM relay_browser_authorization_floors
                WHERE issuer = ${issuer}
                  AND subject = ${item.subject}
                  AND scope_kind = ${item.scope.kind}
                  AND scope_id = ${scopeId}
                LIMIT 1
              `
              persisted.push({
                minimumRevision:
                  rows[0]?.minimumRevision ?? item.minimumRevision,
                scope: item.scope,
                subject: item.subject,
              })
            }
            const generations = yield* sql<{ generation: number }>`
              SELECT generation
              FROM relay_browser_issuer_generations
              WHERE issuer = ${issuer}
              LIMIT 1
            `
            return {
              issuerGeneration: generations[0]?.generation ?? 0,
              items: persisted,
            }
          })
        )
      ),
    reserveBrowserFileReplay: (input) =>
      run(
        "reserve_browser_file_replay",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_browser_file_replays
              WHERE expires_at <= ${input.now}
            `
            const replay = yield* sql<{ found: number }>`
              SELECT 1 AS found
              FROM relay_browser_file_replays
              WHERE capability_id = ${input.capabilityId}
                AND nonce = ${input.nonce}
              LIMIT 1
            `
            if (replay[0]) return "replayed" as const
            const totals = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM relay_browser_file_replays
            `
            if ((totals[0]?.count ?? 0) >= input.maxEntries) {
              return "full" as const
            }
            yield* sql`
              INSERT INTO relay_browser_file_replays (
                capability_id, nonce, expires_at
              ) VALUES (
                ${input.capabilityId}, ${input.nonce}, ${input.expiresAt}
              )
            `
            return "reserved" as const
          })
        )
      ),
    findInvitationById: (invitationId) =>
      run(
        "find_invitation_by_id",
        Effect.gen(function* () {
          const rows = yield* sql<Record<string, unknown>>`
            SELECT
              id,
              role,
              token_hash AS tokenHash,
              actions_json AS actionsJson,
              client_id AS clientId,
              created_at AS createdAt,
              expires_at AS expiresAt
            FROM relay_invitations
            WHERE id = ${invitationId} AND revoked_at IS NULL
            LIMIT 1
          `
          const decoded = yield* decodeInvitationRows(rows)
          const invitation = decoded[0]
          if (!invitation) return null
          return {
            actions: yield* decodeJsonStringArray(invitation.actionsJson),
            clientId: invitation.clientId,
            createdAt: invitation.createdAt,
            expiresAt: invitation.expiresAt,
            id: invitation.id,
            role: invitation.role,
            tokenHash: invitation.tokenHash,
          } satisfies RelayInvitation
        })
      ),
    getMetadata: (key) =>
      run(
        "get_metadata",
        Effect.gen(function* () {
          const rows = yield* sql<{ value: string }>`
            SELECT value FROM relay_metadata WHERE key = ${key} LIMIT 1
          `
          return rows[0]?.value ?? null
        })
      ),
    getRuntimeRecovery: (instanceId) =>
      run(
        "get_runtime_recovery",
        runtimeRecoveries(instanceId).pipe(
          Effect.map((recoveries) => recoveries[0] ?? null)
        )
      ),
    listClients: () =>
      run(
        "list_clients",
        Effect.gen(function* () {
          const rows = yield* sql<Record<string, unknown>>`
            SELECT
              id,
              name,
              created_at AS createdAt,
              invitation_id AS invitationId,
              last_address AS lastAddress,
              last_seen_at AS lastSeenAt,
              public_key AS publicKey,
              role,
              actions_json AS actionsJson,
              origins_json AS originsJson,
              source_cidrs_json AS sourceCidrsJson
            FROM relay_clients
            WHERE revoked_at IS NULL
            ORDER BY created_at ASC
          `
          const decoded = yield* decodeClientRows(rows)
          return yield* Effect.forEach(decoded, clientFromRow)
        })
      ),
    listAudits: (query) =>
      run(
        "list_audits",
        Effect.gen(function* () {
          const boundedLimit = Math.min(
            Math.max(Math.trunc(query.limit), 1),
            2_000
          )
          const filters = [
            sql`COALESCE(json_extract(details_json, '$.operation'), '')
              NOT IN ${sql.in(unlistedRelayAuditOperations)}`,
          ]
          if (query.before) {
            const { id, occurredAt } = query.before
            filters.push(
              id === null
                ? sql`occurred_at < ${occurredAt}`
                : sql`(occurred_at, id) < (${occurredAt}, ${id})`
            )
          }
          if (query.from !== undefined) {
            filters.push(sql`occurred_at >= ${query.from}`)
          }
          if (query.to !== undefined) {
            filters.push(sql`occurred_at <= ${query.to}`)
          }
          if (query.gameServersOnly) {
            // A game server's ID stands alone; whatever else takes its place
            // names its kind first, as `app:<id>`.
            filters.push(
              sql`instr(json_extract(details_json, '$.instanceId'), ':') = 0`
            )
          }
          if (query.instanceIds !== undefined) {
            filters.push(
              sql`json_extract(details_json, '$.instanceId') IN ${sql.in(query.instanceIds)}`
            )
          }
          const rows = yield* sql<Record<string, unknown>>`
            SELECT
              id,
              event,
              client_id AS clientId,
              request_id AS requestId,
              details_json AS detailsJson,
              occurred_at AS occurredAt
            FROM relay_audit
            WHERE ${sql.and(filters)}
            ORDER BY occurred_at DESC, id DESC
            LIMIT ${boundedLimit}
          `
          const decoded = yield* Schema.decodeUnknownEffect(
            Schema.Array(RelayAuditRowSchema)
          )(rows)
          return yield* Effect.forEach(decoded, (row) =>
            decodeAuditDetails(row.detailsJson).pipe(
              Effect.map((details) => ({
                clientId: row.clientId,
                details,
                event: row.event,
                id: row.id,
                occurredAt: row.occurredAt,
                requestId: row.requestId,
              }))
            )
          )
        })
      ),
    listInvitations: (now) =>
      run(
        "list_invitations",
        Effect.gen(function* () {
          const rows = yield* sql<Record<string, unknown>>`
            SELECT
              id,
              role,
              token_hash AS tokenHash,
              actions_json AS actionsJson,
              client_id AS clientId,
              created_at AS createdAt,
              expires_at AS expiresAt
            FROM relay_invitations
            WHERE consumed_at IS NULL
              AND revoked_at IS NULL
              AND expires_at > ${now}
            ORDER BY created_at DESC
          `
          const decoded = yield* decodeInvitationRows(rows)
          return yield* Effect.forEach(decoded, (invitation) =>
            decodeJsonStringArray(invitation.actionsJson).pipe(
              Effect.map((actions) => ({
                actions,
                clientId: invitation.clientId,
                createdAt: invitation.createdAt,
                expiresAt: invitation.expiresAt,
                id: invitation.id,
                role: invitation.role,
                tokenHash: invitation.tokenHash,
              }))
            )
          )
        })
      ),
    listInstanceNames: () =>
      run(
        "list_instance_names",
        sql<RelayStoredInstanceName>`
          SELECT instance_id AS instanceId, name
          FROM relay_instance_names
          ORDER BY instance_id ASC
        `
      ),
    listVolumeNames: (ids) =>
      ids?.length === 0
        ? Effect.succeed([])
        : run(
            "list_volume_names",
            sql<RelayStoredVolumeName>`
              SELECT volume_id AS volumeId, name
              FROM relay_volume_names
              ${ids ? sql`WHERE volume_id IN ${sql.in(ids)}` : sql``}
            `
          ),
    listRuntimeRecoveries: () =>
      run("list_runtime_recoveries", runtimeRecoveries()),
    listDiskLimits: (kind) =>
      run(
        "list_disk_limits",
        sql<{ id: string; bytes: number }>`
          SELECT resource_id AS id, disk_bytes AS bytes
          FROM relay_disk_limits
          WHERE kind = ${kind}
        `.pipe(
          Effect.map((rows) => new Map(rows.map((row) => [row.id, row.bytes])))
        )
      ),
    setDiskLimit: (kind, id, bytes) =>
      run(
        "set_disk_limit",
        (bytes === null
          ? sql`
              DELETE FROM relay_disk_limits
              WHERE kind = ${kind} AND resource_id = ${id}
            `
          : sql`
              INSERT INTO relay_disk_limits (kind, resource_id, disk_bytes)
              VALUES (${kind}, ${id}, ${bytes})
              ON CONFLICT (kind, resource_id) DO UPDATE
              SET disk_bytes = excluded.disk_bytes
            `
        ).pipe(Effect.asVoid)
      ),
    listDatabasePublic: () =>
      run(
        "list_database_public",
        sql<{
          databaseId: string
          hostnames: string
          port: number
          rootLocal: number
        }>`
          SELECT database_id AS databaseId, hostnames, port,
            root_local AS rootLocal
          FROM relay_database_public
        `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              ...row,
              hostnames: storedHostnames(row.hostnames),
              rootLocal: row.rootLocal === 1,
            }))
          )
        )
      ),
    setDatabasePublic: (databaseId, value) =>
      run(
        "set_database_public",
        (value === null
          ? sql`
              DELETE FROM relay_database_public
              WHERE database_id = ${databaseId}
            `
          : sql`
              INSERT INTO relay_database_public (database_id, hostnames, port)
              VALUES (
                ${databaseId}, ${JSON.stringify(value.hostnames)}, ${value.port}
              )
              ON CONFLICT (database_id) DO UPDATE
              SET hostnames = excluded.hostnames,
                  port = excluded.port
            `
        ).pipe(Effect.asVoid)
      ),
    markDatabaseRootLocal: (databaseId) =>
      run(
        "mark_database_root_local",
        sql`
          UPDATE relay_database_public SET root_local = 1
          WHERE database_id = ${databaseId}
        `.pipe(Effect.asVoid)
      ),
    listPendingLimits: () =>
      run(
        "list_pending_limits",
        sql<{
          cpuMillis: number | null
          diskBytes: number | null
          id: string
          memoryBytes: number | null
        }>`
          SELECT
            instance_id AS id,
            cpu_millis AS cpuMillis,
            disk_bytes AS diskBytes,
            memory_bytes AS memoryBytes
          FROM relay_pending_limits
        `.pipe(
          Effect.map(
            (rows) => new Map(rows.map(({ id, ...limits }) => [id, limits]))
          )
        )
      ),
    setPendingLimits: (instanceId, limits) =>
      run(
        "set_pending_limits",
        (limits === null
          ? sql`
              DELETE FROM relay_pending_limits
              WHERE instance_id = ${instanceId}
            `
          : sql`
              INSERT INTO relay_pending_limits (
                instance_id,
                cpu_millis,
                disk_bytes,
                memory_bytes
              ) VALUES (
                ${instanceId},
                ${limits.cpuMillis},
                ${limits.diskBytes},
                ${limits.memoryBytes}
              )
              ON CONFLICT (instance_id) DO UPDATE SET
                cpu_millis = excluded.cpu_millis,
                disk_bytes = excluded.disk_bytes,
                memory_bytes = excluded.memory_bytes
            `
        ).pipe(Effect.asVoid)
      ),
    getPendingPrimaryPort: (instanceId) =>
      run(
        "get_pending_primary_port",
        pendingPrimaryPorts(instanceId).pipe(
          Effect.map((ports) => ports[0] ?? null)
        )
      ),
    listPendingPrimaryPorts: () =>
      run("list_pending_primary_ports", pendingPrimaryPorts()),
    listLifecycleSessions: () =>
      run("list_lifecycle_sessions", lifecycleSessions()),
    listInstanceRoutes: (instanceId) =>
      run(
        "list_instance_routes",
        webRoutes(instanceId).pipe(
          Effect.map((routes) =>
            routes.map(({ instanceId: _instanceId, ...route }) => route)
          )
        )
      ),
    listWebRoutes: () => run("list_web_routes", webRoutes()),
    listCarriedPrimaryRoutes: () =>
      run(
        "list_carried_primary_routes",
        sql<{ instanceId: string; routeId: string }>`
          SELECT route_id AS routeId, instance_id AS instanceId
          FROM relay_carried_primary_routes
          ORDER BY route_id
        `
      ),
    forgetCarriedPrimaryRoutes: (routeIds) =>
      routeIds.length === 0
        ? Effect.void
        : run(
            "forget_carried_primary_routes",
            sql`
              DELETE FROM relay_carried_primary_routes
              WHERE route_id IN ${sql.in(routeIds)}
            `.pipe(Effect.asVoid)
          ),
    pairClient: (input) =>
      run(
        "pair_client",
        sql.withTransaction(
          Effect.gen(function* () {
            const invitation = yield* sql<{ id: string }>`
              SELECT id
              FROM relay_invitations
              WHERE id = ${input.invitationId}
                AND consumed_at IS NULL
                AND revoked_at IS NULL
                AND expires_at > ${input.pairedAt}
              LIMIT 1
            `
            if (!invitation[0]) {
              return yield* Effect.fail(
                new Error("Pairing invitation is expired or already used")
              )
            }
            const existing = yield* sql<{ publicKey: string }>`
              SELECT public_key AS publicKey
              FROM relay_clients
              WHERE id = ${input.id}
              LIMIT 1
            `
            if (existing[0] && existing[0].publicKey !== input.publicKey) {
              return yield* Effect.fail(
                new Error("Relay client identity does not match")
              )
            }
            if (existing[0]) {
              yield* sql`
                UPDATE relay_clients
                SET name = ${input.name},
                    role = ${input.role},
                    actions_json = ${JSON.stringify(input.actions)},
                    origins_json = ${JSON.stringify(input.origins)},
                    source_cidrs_json = ${JSON.stringify(input.sourceCidrs)},
                    last_seen_at = ${input.pairedAt},
                    invitation_id = ${input.invitationId},
                    revoked_reason = NULL,
                    revoked_at = NULL
                WHERE id = ${input.id}
              `
            } else {
              yield* sql`
                INSERT INTO relay_clients (
                  id,
                  name,
                  public_key,
                  role,
                  actions_json,
                  origins_json,
                  source_cidrs_json,
                  created_at,
                  last_seen_at,
                  invitation_id
                ) VALUES (
                  ${input.id},
                  ${input.name},
                  ${input.publicKey},
                  ${input.role},
                  ${JSON.stringify(input.actions)},
                  ${JSON.stringify(input.origins)},
                  ${JSON.stringify(input.sourceCidrs)},
                  ${input.pairedAt},
                  ${input.pairedAt},
                  ${input.invitationId}
                )
              `
            }
            yield* sql`
              UPDATE relay_invitations
              SET consumed_at = ${input.pairedAt}
              WHERE id = ${input.invitationId} AND consumed_at IS NULL
            `
          })
        )
      ),
    restoreClients: (clients) =>
      run(
        "restore_clients",
        sql.withTransaction(
          Effect.forEach(
            clients,
            (client) => sql`
              INSERT OR REPLACE INTO relay_clients (
                id,
                name,
                public_key,
                role,
                actions_json,
                origins_json,
                source_cidrs_json,
                created_at,
                invitation_id
              ) VALUES (
                ${client.id},
                ${client.name},
                ${client.publicKey},
                ${client.role},
                ${JSON.stringify(client.actions)},
                ${JSON.stringify(client.origins)},
                ${JSON.stringify(client.sourceCidrs)},
                ${client.createdAt},
                ${client.invitationId}
              )
            `,
            { discard: true }
          )
        )
      ),
    setClientOrigins: (clientId, origins) =>
      run(
        "set_client_origins",
        sql`
          UPDATE relay_clients
          SET origins_json = ${JSON.stringify(origins)}
          WHERE id = ${clientId}
        `.pipe(Effect.asVoid)
      ),
    storageRevocations: () =>
      runUntraced(
        "storage_revocations",
        sql<{ key: string; clientId: string }>`
          SELECT key, value AS clientId FROM relay_metadata
          WHERE key GLOB 'storage.revoke.*'
        `
      ),
    finishStorageRevocation: (key) =>
      run(
        "finish_storage_revocation",
        sql`DELETE FROM relay_metadata WHERE key = ${key} AND key GLOB 'storage.revoke.*'`.pipe(
          Effect.asVoid
        )
      ),
    revokeClient: (clientId, revokedAt) =>
      run(
        "revoke_client",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ id: string }>`
              SELECT id
              FROM relay_clients
              WHERE id = ${clientId} AND revoked_at IS NULL
              LIMIT 1
            `
            if (!rows[0]) return false
            yield* sql`
              UPDATE relay_clients
              SET revoked_at = ${revokedAt}
              WHERE id = ${clientId} AND revoked_at IS NULL
            `
            // The CLI shares SQLite with the running Relay, but only the
            // latter owns the storage lane. Keep each removal until applied,
            // even if the client pairs again or the Relay restarts.
            yield* sql`INSERT INTO relay_metadata (key, value)
              VALUES (${"storage.revoke." + randomUUID()}, ${clientId})`
            // A revoked Hearth no longer holds the Relay paused.
            yield* sql`DELETE FROM relay_pause_holds WHERE client_id = ${clientId}`
            return true
          })
        )
      ),
    revokeInvitation: (invitationId, revokedAt) =>
      run(
        "revoke_invitation",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ id: string }>`
              SELECT id
              FROM relay_invitations
              WHERE id = ${invitationId}
                AND consumed_at IS NULL
                AND revoked_at IS NULL
              LIMIT 1
            `
            if (!rows[0]) return false
            yield* sql`
              UPDATE relay_invitations
              SET revoked_at = ${revokedAt}
              WHERE id = ${invitationId}
                AND consumed_at IS NULL
                AND revoked_at IS NULL
            `
            return true
          })
        )
      ),
    setMetadata: (key, value) =>
      run(
        "set_metadata",
        sql`
          INSERT INTO relay_metadata (key, value)
          VALUES (${key}, ${value})
          ON CONFLICT (key) DO UPDATE SET value = excluded.value
        `.pipe(Effect.asVoid)
      ),
    setInstanceName: (instanceId, name) =>
      run(
        "set_instance_name",
        sql`
          INSERT INTO relay_instance_names (instance_id, name, updated_at)
          VALUES (${instanceId}, ${name}, ${Date.now()})
          ON CONFLICT (instance_id) DO UPDATE
          SET name = excluded.name, updated_at = excluded.updated_at
        `.pipe(Effect.asVoid)
      ),
    setVolumeName: (volumeId, name) =>
      run(
        "set_volume_name",
        sql`
          INSERT INTO relay_volume_names (volume_id, name, updated_at)
          VALUES (${volumeId}, ${name}, ${Date.now()})
          ON CONFLICT (volume_id) DO UPDATE
          SET name = excluded.name, updated_at = excluded.updated_at
        `.pipe(Effect.asVoid)
      ),
    setRuntimeRecovery: (recovery) =>
      run(
        "set_runtime_recovery",
        sql`
          INSERT INTO relay_runtime_recovery (
            instance_id,
            desired_state,
            phase,
            attempts,
            next_attempt_at,
            last_started_at,
            last_exit_code,
            last_exit_at,
            last_oom_killed,
            last_reason,
            last_runtime_ms,
            stop_pending,
            updated_at
          ) VALUES (
            ${recovery.instanceId},
            ${recovery.desiredState},
            ${recovery.phase},
            ${recovery.attempts},
            ${recovery.nextAttemptAt},
            ${recovery.lastStartedAt},
            ${recovery.lastExitCode},
            ${recovery.lastExitAt},
            ${recovery.lastOomKilled ? 1 : 0},
            ${recovery.lastReason},
            ${recovery.lastRuntimeMs},
            ${recovery.stopPending ? 1 : 0},
            ${recovery.updatedAt}
          )
          ON CONFLICT (instance_id) DO UPDATE SET
            desired_state = excluded.desired_state,
            phase = excluded.phase,
            attempts = excluded.attempts,
            next_attempt_at = excluded.next_attempt_at,
            last_started_at = excluded.last_started_at,
            last_exit_code = excluded.last_exit_code,
            last_exit_at = excluded.last_exit_at,
            last_oom_killed = excluded.last_oom_killed,
            last_reason = excluded.last_reason,
            last_runtime_ms = excluded.last_runtime_ms,
            stop_pending = excluded.stop_pending,
            updated_at = excluded.updated_at
        `.pipe(Effect.asVoid)
      ),
    setLifecycleSession: (session) =>
      run(
        "set_lifecycle_session",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_instance_lifecycle_events
              WHERE instance_id = ${session.instanceId}
            `
            yield* Effect.forEach(
              session.events,
              (event) =>
                sql`
                  INSERT INTO relay_instance_lifecycle_events (
                    instance_id,
                    state,
                    time
                  ) VALUES (
                    ${session.instanceId},
                    ${event.state},
                    ${event.time}
                  )
                `,
              { discard: true }
            )
          })
        )
      ),
    deleteInstanceName: (instanceId) =>
      run(
        "delete_instance_name",
        sql`
          DELETE FROM relay_instance_names WHERE instance_id = ${instanceId}
        `.pipe(Effect.asVoid)
      ),
    deleteVolumeName: (volumeId) =>
      run(
        "delete_volume_name",
        sql`
          DELETE FROM relay_volume_names WHERE volume_id = ${volumeId}
        `.pipe(Effect.asVoid)
      ),
    listAppVolumeReferences: (appId) =>
      run(
        "list_app_volume_references",
        sql<RelayAppVolumeReference>`
          SELECT client_id AS clientId, app_id AS appId, volume_id AS volumeId
          FROM relay_app_volume_references
          ${appId === undefined ? sql`` : sql`WHERE app_id = ${appId}`}
          ORDER BY client_id ASC, app_id ASC, volume_id ASC
        `
      ),
    listVolumeClients: () =>
      run(
        "list_volume_clients",
        sql<{ id: string; name: string }>`
          SELECT id, name FROM relay_clients WHERE revoked_at IS NULL ORDER BY created_at ASC
        `
      ),
    listVolumeReferenceImports: () =>
      run(
        "list_volume_reference_imports",
        sql<{
          clientId: string
          connectionId: string
          importedAt: number
          unresolvedJson: string
        }>`
          SELECT client_id AS clientId, connection_id AS connectionId,
            imported_at AS importedAt, unresolved_json AS unresolvedJson
          FROM relay_volume_reference_imports
          ORDER BY client_id ASC
        `.pipe(
          Effect.map((rows) =>
            rows.map((row): RelayVolumeReferenceImport => ({
              clientId: row.clientId,
              connectionId: row.connectionId,
              importedAt: row.importedAt,
              unresolvedAppIds: decodeUnresolved(row.unresolvedJson),
            }))
          )
        )
      ),
    replaceAppVolumeReferences: (clientId, appId, volumeIds) =>
      run(
        "replace_app_volume_references",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_app_volume_references
              WHERE client_id = ${clientId} AND app_id = ${appId}
            `
            yield* insertAppVolumeReferences(clientId, appId, volumeIds)
            yield* resolveAppVolumeReferences(clientId, new Set([appId]))
          })
        )
      ),
    importAppVolumeReferences: (
      clientId,
      connectionId,
      apps,
      unresolvedAppIds
    ) =>
      run(
        "import_app_volume_references",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_app_volume_references
              WHERE client_id = ${clientId}
            `
            for (const app of apps) {
              yield* insertAppVolumeReferences(
                clientId,
                app.appId,
                app.volumeIds
              )
            }
            const unresolved = JSON.stringify([...new Set(unresolvedAppIds)])
            yield* sql`
              INSERT INTO relay_volume_reference_imports (
                client_id, connection_id, imported_at, unresolved_json
              ) VALUES (
                ${clientId}, ${connectionId}, ${Date.now()}, ${unresolved}
              )
              ON CONFLICT (client_id) DO UPDATE
              SET connection_id = excluded.connection_id,
                  imported_at = excluded.imported_at,
                  unresolved_json = excluded.unresolved_json
            `
          })
        )
      ),
    deleteAppVolumeReferences: (clientId, appId) =>
      run(
        "delete_app_volume_references",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_app_volume_references
              WHERE client_id = ${clientId} AND app_id = ${appId}
            `
            yield* resolveAppVolumeReferences(clientId, new Set([appId]))
          })
        )
      ),
    bumpAppPowerRevision: (appId, now) =>
      run(
        "bump_app_power_revision",
        sql`
          INSERT INTO relay_app_power_revisions (app_id, revision, updated_at)
          VALUES (${appId}, 1, ${now})
          ON CONFLICT (app_id) DO UPDATE
          SET revision = revision + 1, updated_at = excluded.updated_at
        `.pipe(Effect.asVoid)
      ),
    listAppPowerRevisions: (appIds) =>
      appIds.length === 0
        ? Effect.succeed(new Map<string, number>())
        : run(
            "list_app_power_revisions",
            sql<{ appId: string; revision: number }>`
              SELECT app_id AS appId, revision
              FROM relay_app_power_revisions
              WHERE app_id IN ${sql.in(appIds)}
            `.pipe(
              Effect.map(
                (rows) => new Map(rows.map((row) => [row.appId, row.revision]))
              )
            )
          ),
    holdVolumeReferenceImport: (clientId) =>
      run(
        "hold_volume_reference_import",
        sql`
          DELETE FROM relay_volume_reference_imports
          WHERE client_id = ${clientId}
        `.pipe(Effect.asVoid)
      ),
    deleteRuntimeRecovery: (instanceId) =>
      run(
        "delete_runtime_recovery",
        sql`
          DELETE FROM relay_runtime_recovery WHERE instance_id = ${instanceId}
        `.pipe(Effect.asVoid)
      ),
    deletePendingPrimaryPort: (instanceId) =>
      run(
        "delete_pending_primary_port",
        sql`
          DELETE FROM relay_pending_primary_ports
          WHERE instance_id = ${instanceId}
        `.pipe(Effect.asVoid)
      ),
    deleteLifecycleSession: (instanceId) =>
      run(
        "delete_lifecycle_session",
        sql`
          DELETE FROM relay_instance_lifecycle_events
          WHERE instance_id = ${instanceId}
        `.pipe(Effect.asVoid)
      ),
    setPendingPrimaryPort: (instanceId, port) =>
      run(
        "set_pending_primary_port",
        sql`
          INSERT INTO relay_pending_primary_ports (
            instance_id,
            internal_port,
            protocol,
            updated_at
          ) VALUES (
            ${instanceId},
            ${port.internalPort},
            ${port.protocol},
            ${Date.now()}
          )
          ON CONFLICT (instance_id) DO UPDATE SET
            internal_port = excluded.internal_port,
            protocol = excluded.protocol,
            updated_at = excluded.updated_at
        `.pipe(Effect.asVoid)
      ),
    replaceInstanceRoutes: (instanceId, routes) =>
      run(
        "replace_instance_routes",
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              DELETE FROM relay_web_routes WHERE instance_id = ${instanceId}
            `
            const now = Date.now()
            for (const route of routes) {
              yield* sql`
                INSERT INTO relay_web_routes (
                  id,
                  instance_id,
                  hostname,
                  name,
                  path,
                  service,
                  strip_prefix,
                  target_port,
                  www,
                  https_redirect,
                  compress,
                  kiln_file,
                  redirect_to,
                  redirect_permanent,
                  redirect_preserve_path,
                  created_at,
                  updated_at
                ) VALUES (
                  ${route.id},
                  ${instanceId},
                  ${route.hostname},
                  ${route.name},
                  ${route.path ?? ""},
                  ${route.service ?? null},
                  ${route.stripPrefix ? 1 : 0},
                  ${route.targetPort},
                  ${route.www},
                  ${route.httpsRedirect ? 1 : 0},
                  ${route.compress ? 1 : 0},
                  ${route.kilnFile ? 1 : 0},
                  ${route.redirect?.to ?? null},
                  ${route.redirect?.permanent === false ? 0 : 1},
                  ${route.redirect?.preservePath === false ? 0 : 1},
                  ${now},
                  ${now}
                )
              `
            }
          })
        )
      ),
    touchClient: (clientId, seenAt, address) =>
      run(
        "touch_client",
        sql`
          UPDATE relay_clients
          SET last_seen_at = ${seenAt}, last_address = ${address}
          WHERE id = ${clientId} AND revoked_at IS NULL
        `.pipe(Effect.asVoid)
      ),
    updateClient: (input) =>
      run(
        "update_client",
        sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ id: string }>`
              SELECT id
              FROM relay_clients
              WHERE id = ${input.clientId} AND revoked_at IS NULL
              LIMIT 1
            `
            if (!rows[0]) return false
            yield* sql`
              UPDATE relay_clients
              SET name = ${input.name},
                  role = ${input.role},
                  actions_json = ${JSON.stringify(input.actions)},
                  source_cidrs_json = ${JSON.stringify(input.sourceCidrs)}
              WHERE id = ${input.clientId} AND revoked_at IS NULL
            `
            return true
          })
        )
      ),
  })
})

export const RelayStateStoreLive = Layer.effect(
  RelayStateStore,
  makeRelayStateStore
)

export function makeRelayStateLayer(filename: string) {
  return RelayStateStoreLive.pipe(
    Layer.provide(SqliteClient.layer({ filename }))
  )
}

function decodeJsonStringArray(value: string) {
  return Effect.try({
    try: (): unknown => JSON.parse(value),
    catch: (cause) => RelayStateError.make({ operation: "decode_json", cause }),
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(StringArraySchema)))
}

function decodeAuditDetails(value: string) {
  return Effect.try({
    try: (): unknown => JSON.parse(value),
    catch: (cause) => RelayStateError.make({ operation: "decode_json", cause }),
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(RelayAuditDetailsSchema)))
}

function decodeBackupTaskInput(value: string) {
  return Effect.try({
    try: () => backupTaskInputSchema.parse(JSON.parse(value)),
    catch: (cause) => RelayStateError.make({ operation: "decode_json", cause }),
  })
}

function decodeBackupTaskResult(value: string) {
  return Effect.try({
    try: () => backupTaskResultSchema.parse(JSON.parse(value)),
    catch: (cause) => RelayStateError.make({ operation: "decode_json", cause }),
  })
}

const UNPARSEABLE_BACKUP_TASK_ERROR =
  "The Relay journal row could not be parsed"

function parseBackupTaskInputJson(value: string): unknown {
  return Result.getOrNull(Result.try((): unknown => JSON.parse(value)))
}

function fallbackBackupTarget(input: unknown): BackupTaskInput["target"] {
  if (!input || typeof input !== "object" || !("target" in input)) {
    return { id: "unknown", kind: "instance" }
  }
  const parsed = backupTargetSchema.safeParse(input.target)
  return parsed.success ? parsed.data : { id: "unknown", kind: "instance" }
}

function fallbackSnapshotId(input: unknown): string {
  if (!input || typeof input !== "object" || !("snapshotId" in input)) {
    return "00000000"
  }
  const parsed = resticSnapshotIdSchema.safeParse(input.snapshotId)
  return parsed.success ? parsed.data : "00000000"
}

function fallbackBackupTaskInput(
  row: typeof RelayBackupTaskRowSchema.Type
): BackupTaskInput | null {
  const parsed = parseBackupTaskInputJson(row.inputJson)
  const target = fallbackBackupTarget(parsed)
  const snapshotId = fallbackSnapshotId(parsed)
  const candidate =
    row.kind === "export"
      ? {
          backupId: row.backupId,
          kind: "export" as const,
          snapshotId,
          target,
          taskId: row.taskId,
          ttlMs: BACKUP_EXPORT_TTL_MIN_MS,
        }
      : row.kind === "prune"
        ? {
            backupId: row.backupId,
            kind: "prune" as const,
            target,
            taskId: row.taskId,
          }
        : row.kind === "restore"
          ? {
              backupId: row.backupId,
              kind: "restore" as const,
              source: {
                bytes: 0,
                checksumSha256: "0".repeat(64),
                kind: "local" as const,
              },
              target,
              taskId: row.taskId,
            }
          : row.kind === "delete"
            ? {
                backupId: row.backupId,
                destination: { kind: "local" as const },
                kind: "delete" as const,
                target,
                taskId: row.taskId,
              }
            : {
                artifactKind: "archive" as const,
                backupId: row.backupId,
                destination: { kind: "local" as const },
                exclude: [],
                kind: "create" as const,
                maxBytes: null,
                mode: "full" as const,
                reason: "manual" as const,
                target,
                taskId: row.taskId,
              }
  const decoded = backupTaskInputSchema.safeParse(candidate)
  return decoded.success ? decoded.data : null
}

function fallbackFailedBackupTask(
  row: typeof RelayBackupTaskRowSchema.Type
): RelayBackupTask | null {
  if (
    row.status !== "cancelled" &&
    row.status !== "failed" &&
    row.status !== "succeeded"
  ) {
    return null
  }
  const input = fallbackBackupTaskInput(row)
  if (!input) return null
  const decoded = relayBackupTaskSchema.safeParse({
    backupId: row.backupId,
    bytesCompleted: row.bytesCompleted,
    bytesTotal: row.bytesTotal,
    createdAt: row.createdAt,
    currentArtifactId: null,
    currentPath: null,
    error: row.error ?? UNPARSEABLE_BACKUP_TASK_ERROR,
    finishedAt: row.finishedAt ?? row.updatedAt,
    input,
    inputRefreshRequired: false,
    kind: row.kind,
    phase: null,
    result: null,
    startedAt: row.startedAt,
    status: "failed",
    taskId: row.taskId,
    updatedAt: row.updatedAt,
  })
  return decoded.success ? decoded.data : null
}

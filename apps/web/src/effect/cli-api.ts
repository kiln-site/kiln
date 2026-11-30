import { randomUUID } from "node:crypto"

import type { CliPrincipal } from "@/effect/cli-access"
import {
  brickMemoryInput,
  brickSchema,
  type BrickRecipe,
  cliActivityResponseSchema,
  cliBackupDownloadRequestSchema,
  cliBackupDownloadResponseSchema,
  cliBackupMutationResponseSchema,
  cliBackupTargetsResponseSchema,
  cliBackupsResponseSchema,
  cliCreateServerRequestSchema,
  cliCreateBackupRequestSchema,
  cliDeleteBackupRequestSchema,
  cliDeleteBackupResponseSchema,
  cliDeleteServerRequestSchema,
  cliFileTargetSchema,
  cliFileWriteRequestSchema,
  cliPowerRequestSchema,
  cliPowerResponseSchema,
  cliRelayInfoResponseSchema,
  cliRelaySchema,
  cliRelaysResponseSchema,
  cliRestoreBackupRequestSchema,
  cliRestoreBackupResponseSchema,
  cliRemoteFileUploadRequestSchema,
  cliRemoteFileUploadResponseSchema,
  cliServerSchema,
  cliServerInfoResponseSchema,
  cliServerMutationResponseSchema,
  cliSftpResponseSchema,
  cliUpdateServerStartupRequestSchema,
  databaseEngineSupportsLogicalBackups,
  relayConsoleCommandResultSchema,
  relayConsoleSchema,
  relayFileContentSchema,
  relayFileTreeSchema,
  backupStorageProviderName,
  relayInstanceSchema,
  relayRemoteFileUploadSchema,
  relayRemoteFileUploadResultSchema,
  relaySnapshotSchema,
  type BackupTarget,
  type ResourceLimitsInput,
} from "@workspace/contracts"
import { Effect, Option, Predicate, Result, Schedule } from "effect"
import { logException } from "@workspace/telemetry"
import { z } from "zod"

import { cliRelaySubject, requireCliWrite } from "@/effect/cli-access"
import {
  listBackupCatalogEffect,
  reserveBackupDeleteEffect,
  reserveBackupExportEffect,
  reserveBackupRestoreEffect,
  reserveDatabaseBackupEffect,
  reserveInstanceBackupEffect,
  reservePlatformBackupEffect,
  type BackupCatalogRecord,
  type BackupDispatch,
} from "@/effect/backups"
import {
  listBackupStorageEffect,
  loadBackupStorageCredentialEffect,
  loadBackupStorageEffect,
} from "@/backups/destinations/s3"
import { backupLatestFailure } from "@/lib/backup-failure-presentation"
import { CliAccessError, RelayUnavailableError } from "@/effect/errors"
import { InstanceDirectory } from "@/effect/instance-ids"
import {
  allowedInstanceIdsEffect,
  hasPlatformPermission,
  isPlatformAdmin,
  listUserGrantsEffect,
  requireRelayPermissionEffect,
} from "@/lib/access-control"
import { hasBackupPermission } from "@/lib/backup-access"
import type { BackupAction } from "@/lib/backup-target-permissions"
import { publishBackupChange } from "@/lib/backup-realtime.server"
import { signLocalBackupDownload } from "@/backups/destinations/local"
import { signS3BackupDownload } from "@/backups/destinations/s3"
import { backupDestinationUse } from "@/backups/destinations/use"
import type { AccessPermission } from "@/lib/permissions"
import { grantHasPermission } from "@/lib/permissions"
import { invalidateRelayCache, relayCachePolicy } from "@/lib/relay-client"
import { relayRpc } from "@/lib/relay-connection"
import {
  dispatchBackupTask,
  cancelCreateForDelete,
  reconcileRelayBackups,
} from "@/lib/backup-reconciliation"
import {
  instanceDeletionNameEffect,
  requireDeleteConfirmationEffect,
} from "@/lib/delete-confirmation.server"
import {
  awaitResourceDeletion,
  requestResourceDeletion,
} from "@/lib/resource-deletion.server"
import { kilnInstallationId } from "@/effect/installation"
import {
  listPersistedRelaysEffect,
  type PersistedRelay,
} from "@/lib/relay-registry"
import { listManagedDatabaseRecordsEffect } from "@/effect/managed-databases"
import { recordCreatedInstanceEffect } from "@/lib/instance-registry"
import { getActivityForUser } from "@/server/activity-data.server"
import { provisionInstanceDomainBestEffort } from "@/server/addresses.server"
import { visibleBrickCatalogs } from "@/server/brick-catalogs.server"
import { cliInvalidRequest } from "@/lib/cli-http"
import { runOperation } from "@/operations/operation"
import { instancePower } from "@/server/instance-verbs.server"
import { dockerMemoryBytes } from "@/lib/managed-java-flags"
import { relayResourceLimitsRequest } from "@/lib/resource-limits.server"
import {
  startupConfigurationChanged,
  startupPowerPermission,
  startupResourceLimitsChanged,
} from "@/lib/startup-permissions"

const CLI_RELAY_LONG_OPERATION_TIMEOUT_MS = 180_000

type RelaySftpConnection = NonNullable<
  z.infer<typeof relaySnapshotSchema>["relay"]
>["sftp"]

export const collectAvailableCliRelaySnapshotsEffect = Effect.fn(
  "cli.api.servers.collectAvailableRelays"
)(function* <TSnapshot>(
  requests: ReadonlyArray<{
    relayId: string
    snapshot: Effect.Effect<TSnapshot, CliAccessError>
  }>
) {
  const snapshots = yield* Effect.forEach(
    requests,
    ({ relayId, snapshot }) =>
      snapshot.pipe(
        Effect.map(Option.some),
        Effect.catchTag("CliAccessError", (error) =>
          Effect.logWarning(
            "Skipping unavailable Relay while listing CLI servers",
            error
          ).pipe(
            Effect.annotateLogs({
              "kiln.error_code": error.code,
              "kiln.relay_id": relayId,
            }),
            Effect.as(Option.none<TSnapshot>())
          )
        )
      ),
    { concurrency: 4 }
  )
  return snapshots.filter(Option.isSome).map((snapshot) => snapshot.value)
})

export const listCliServersEffect = Effect.fn("cli.api.servers.list")(
  function* (principal: CliPrincipal) {
    const relays = (yield* listPersistedRelaysEffect()).filter(
      (relay) => relay.enabled
    )
    const availableSnapshots = yield* collectAvailableCliRelaySnapshotsEffect(
      relays.map((relay) => ({
        relayId: relay.id,
        snapshot: relayRpcEffect(relay, "relay.snapshot", {}, principal).pipe(
          Effect.flatMap((value) => parseRelaySnapshot(value)),
          Effect.map((snapshot) => ({ relay, snapshot }))
        ),
      }))
    )
    const snapshots = yield* Effect.forEach(
      availableSnapshots,
      ({ relay, snapshot }) =>
        allowedInstanceIdsEffect(
          principal.user,
          relay.id,
          snapshot.instances.map((instance) => instance.id)
        ).pipe(
          Effect.map((allowed) => ({
            instances: snapshot.instances.filter((instance) =>
              allowed.has(instance.id)
            ),
            relay,
          }))
        ),
      { concurrency: 4 }
    )
    return {
      servers: snapshots.flatMap(({ instances, relay }) =>
        instances.map((instance) =>
          cliServerSchema.parse({
            id: instance.id,
            instanceId: instance.id,
            name: instance.name,
            relayId: relay.id,
            relayName: relay.name,
            state: instance.observedState,
          })
        )
      ),
    }
  }
)

export const listCliRelaysEffect = Effect.fn("cli.api.relays.list")(function* (
  principal: CliPrincipal
) {
  const relays = (yield* listPersistedRelaysEffect()).filter(
    (relay) => relay.enabled
  )
  const visibleRelayIds = isPlatformAdmin(principal.user)
    ? new Set(relays.map((relay) => relay.id))
    : new Set(
        (yield* listUserGrantsEffect(principal.user.id)).flatMap((grant) =>
          grant.resourceType === "relay" &&
          grantHasPermission(grant, "relay.read")
            ? [grant.relayId]
            : []
        )
      )
  const visible = relays.filter((relay) => visibleRelayIds.has(relay.id))
  const snapshots = yield* Effect.forEach(
    visible,
    (relay) =>
      relayRpcEffect(relay, "relay.snapshot", {}, principal).pipe(
        Effect.flatMap(parseRelaySnapshot),
        Effect.map(Option.some),
        Effect.catchTag("CliAccessError", () =>
          Effect.succeed(Option.none<z.infer<typeof relaySnapshotSchema>>())
        ),
        Effect.map((snapshot) => ({ relay, snapshot }))
      ),
    { concurrency: 4 }
  )
  return cliRelaysResponseSchema.parse({
    relays: snapshots.map(({ relay, snapshot }) =>
      cliRelaySummary(relay, Option.getOrNull(snapshot))
    ),
  })
})

export const getCliRelayInfoEffect = Effect.fn("cli.api.relays.info")(
  function* (principal: CliPrincipal, relayId: string) {
    const relay = yield* authorizeRelay(principal, relayId, "relay.read")
    const snapshot = yield* relayRpcEffect(
      relay,
      "relay.snapshot",
      {},
      principal
    ).pipe(Effect.flatMap(parseRelaySnapshot))
    return cliRelayInfoResponseSchema.parse({
      relay: cliRelaySummary(relay, snapshot),
      node: {
        connectedAt: snapshot.node.connectedAt,
        cpuCores: snapshot.node.cpu.cores,
        cpuLoadPercent: snapshot.node.cpu.loadPercent,
        id: snapshot.node.id,
        memory: snapshot.node.memory,
        name: snapshot.node.name,
        startedAt: snapshot.node.startedAt,
        storage: snapshot.node.storage,
        uptimeSeconds: snapshot.node.uptimeSeconds,
      },
    })
  }
)

export const getCliServerInfoEffect = Effect.fn("cli.api.servers.info")(
  function* (
    principal: CliPrincipal,
    input: { instanceId: string; relayId: string }
  ) {
    const { instance, relay } = yield* loadAuthorizedInstance(
      principal,
      input,
      "instance.read"
    )
    return cliServerInfoResponseSchema.parse({
      relay: { id: relay.id, name: relay.name },
      server: cliServerMetadata(instance),
    })
  }
)

export const listCliActivityEffect = Effect.fn("cli.api.activity.list")(
  function* (principal: CliPrincipal, limit: number) {
    const activity = yield* Effect.tryPromise({
      try: () => getActivityForUser(principal.user, { limit }),
      catch: (cause) =>
        CliAccessError.make({
          code: "unexpected_error",
          message: "Hearth could not load activity.",
          retryable: false,
          cause,
        }),
    })
    return cliActivityResponse(activity.entries, limit)
  }
)

export const listCliBackupsEffect = Effect.fn("cli.api.backups.list")(
  function* (principal: CliPrincipal, limit: number) {
    const grants = isPlatformAdmin(principal.user)
      ? []
      : yield* listUserGrantsEffect(principal.user.id)
    const catalog = yield* loadCliBackupCatalogEffect()
    const visibleRelayIds = new Set(
      catalog
        .filter((backup) =>
          hasBackupPermission(principal.user, grants, backup, "backup.read")
        )
        .map((backup) => backup.relayId)
    )
    const relays = (yield* listPersistedRelaysEffect()).filter(
      (relay) => relay.enabled && visibleRelayIds.has(relay.id)
    )
    yield* Effect.forEach(
      relays,
      (relay) =>
        Effect.tryPromise({
          try: () => reconcileRelayBackups(relay, cliRelaySubject(principal)),
          catch: () => undefined,
        }).pipe(Effect.ignore),
      { concurrency: 4 }
    )
    const reconciled = yield* loadCliBackupCatalogEffect()
    const providers = new Map(
      (yield* listBackupStorageEffect()).map((storage) => [
        storage.id,
        backupStorageProviderName(storage.endpoint),
      ])
    )
    return cliBackupsResponseSchema.parse({
      backups: reconciled
        .filter((backup) =>
          hasBackupPermission(principal.user, grants, backup, "backup.read")
        )
        .slice(0, limit)
        .map((backup) =>
          cliBackupSummary(
            backup,
            (storageId) => providers.get(storageId) ?? null
          )
        ),
    })
  }
)

export const listCliBackupTargetsEffect = Effect.fn("cli.api.backups.targets")(
  function* (principal: CliPrincipal) {
    const [servers, records, relays, grants] = yield* Effect.all(
      [
        listCliServersEffect(principal),
        mapCliBackupFailure(
          listManagedDatabaseRecordsEffect(),
          "Hearth could not inspect managed databases."
        ),
        listPersistedRelaysEffect(),
        isPlatformAdmin(principal.user)
          ? Effect.succeed([])
          : listUserGrantsEffect(principal.user.id),
      ],
      { concurrency: 4 }
    )
    const relayNames = new Map(relays.map((relay) => [relay.id, relay.name]))
    const enabledRelayIds = new Set(
      relays.flatMap((relay) => (relay.enabled ? [relay.id] : []))
    )
    const canCreate = new Set<string>()
    for (const grant of grants) {
      if (grantHasPermission(grant, "backup.create"))
        canCreate.add(
          JSON.stringify([grant.relayId, grant.resourceType, grant.resourceId])
        )
    }
    const canCreateOnTarget = (
      relayId: string,
      type: "instance" | "database",
      id: string
    ) =>
      isPlatformAdmin(principal.user) ||
      canCreate.has(JSON.stringify([relayId, "relay", relayId])) ||
      canCreate.has(JSON.stringify([relayId, type, id]))
    const targets = [
      ...servers.servers.flatMap((server) =>
        canCreateOnTarget(server.relayId, "instance", server.instanceId)
          ? [
              {
                kind: "server",
                name: server.name,
                reference: server.instanceId,
                relayId: server.relayId,
                relayName: server.relayName,
              },
            ]
          : []
      ),
      ...records.flatMap((record) =>
        cliDatabaseSupportsLogicalBackups(record) &&
        enabledRelayIds.has(record.relayId) &&
        canCreateOnTarget(record.relayId, "database", record.databaseId)
          ? [
              {
                kind: "database",
                name: record.name,
                reference: record.databaseId,
                relayId: record.relayId,
                relayName: relayNames.get(record.relayId) ?? record.relayId,
              },
            ]
          : []
      ),
      ...(isPlatformAdmin(principal.user)
        ? relays.flatMap((relay) =>
            relay.enabled
              ? [
                  {
                    kind: "platform",
                    name: "Kiln platform",
                    reference: relay.id,
                    relayId: relay.id,
                    relayName: relay.name,
                  },
                ]
              : []
          )
        : []),
    ]
    return cliBackupTargetsResponseSchema.parse({ targets })
  }
)

export const createCliBackupEffect = Effect.fn("cli.api.backups.create")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    yield* requireCliWrite(principal)
    const input = yield* parseInput(cliCreateBackupRequestSchema, unknownInput)
    const relay = yield* authorizeCliBackupCreateTarget(principal, input)
    yield* validateCliBackupStorage(principal, input)
    const backupId = randomUUID()
    const taskId = randomUUID()
    const common = {
      backupId,
      createdBy: principal.user.id,
      name: input.name,
      relayId: relay.id,
      requestedMaxBytes: null,
      storageIds: [input.storageId],
      taskId,
    }
    const dispatch = yield* mapCliBackupFailure(
      input.targetKind === "instance"
        ? reserveInstanceBackupEffect({
            ...common,
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            targetId: input.targetId,
          })
        : input.targetKind === "database"
          ? reserveDatabaseBackupEffect({
              ...common,
              ...(input.mode === undefined ? {} : { mode: input.mode }),
              targetId: input.targetId,
            })
          : reservePlatformBackupEffect({
              ...common,
              targetId: kilnInstallationId(),
            }),
      "Hearth could not reserve the backup."
    )
    yield* Effect.sync(() => publishBackupChange(relay.id, backupId))
    const relayAccepted = yield* enqueueCliBackupEffect(
      principal,
      relay,
      dispatch
    )
    return cliBackupMutationResponseSchema.parse({
      backupId,
      relayAccepted,
      taskId,
    })
  }
)

export const restoreCliBackupEffect = Effect.fn("cli.api.backups.restore")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    yield* requireCliWrite(principal)
    const input = yield* parseInput(cliRestoreBackupRequestSchema, unknownInput)
    const catalog = (yield* loadCliBackupCatalogEffect()).find(
      (candidate) => candidate.id === input.backupId
    )
    const elsewhere =
      input.targetId !== undefined && input.targetId !== catalog?.targetId
    // Into another resource it copies the backup's data there, which takes
    // permission to download it; into its own, to restore it.
    const { backup } = yield* loadCliBackupForAction(
      principal,
      input.backupId,
      elsewhere ? "backup.download" : "backup.restore"
    )
    const destination = {
      id: input.targetId ?? backup.targetId,
      kind: backup.targetKind,
    }
    if (
      backup.status !== "available" ||
      (backup.targetKind !== "instance" && backup.targetKind !== "database") ||
      (backup.backupMode === "incremental"
        ? backup.artifactKind !== "restic_snapshot"
        : backup.artifactKind !==
          (backup.targetKind === "instance" ? "archive" : "database_dump"))
    ) {
      return yield* cliConflict(
        "Only complete server or database backups can be restored."
      )
    }
    const relay = yield* requiredRelay(backup.relayId)
    if (elsewhere) {
      yield* requireCliBackupPermission(
        principal,
        backup,
        "backup.restore",
        destination
      )
    }
    if (input.safetyBackup) {
      yield* requireCliBackupPermission(
        principal,
        backup,
        "backup.create",
        destination
      )
    }
    if (backup.targetKind === "instance") {
      const snapshot = yield* relayRpcEffect(
        relay,
        "relay.snapshot",
        {},
        principal
      ).pipe(Effect.flatMap(parseRelaySnapshot))
      const instance = snapshot.instances.find(
        (candidate) => candidate.id === destination.id
      )
      if (!instance)
        return yield* cliNotFound("The restore target was not found.")
      if (
        instance.observedState !== "stopped" ||
        instance.desiredState !== "stopped"
      ) {
        return yield* cliConflict(
          "Stop the server before restoring its backup."
        )
      }
    } else {
      const records = yield* mapCliBackupFailure(
        listManagedDatabaseRecordsEffect(),
        "Hearth could not inspect managed databases."
      )
      if (
        !records.some(
          (record) =>
            record.relayId === relay.id && record.databaseId === destination.id
        )
      ) {
        return yield* cliNotFound("The restore target was not found.")
      }
    }
    // A safety backup stays on the Relay.
    const safety = input.safetyBackup
      ? yield* mapCliBackupFailure(
          backup.targetKind === "instance"
            ? reserveInstanceBackupEffect({
                backupId: randomUUID(),
                createdBy: principal.user.id,
                name: `Before restoring ${backup.name}`.slice(0, 120),
                reason: "pre_restore",
                storageIds: [null],
                relayId: relay.id,
                requestedMaxBytes: null,
                targetId: destination.id,
                taskId: randomUUID(),
              })
            : reserveDatabaseBackupEffect({
                backupId: randomUUID(),
                createdBy: principal.user.id,
                name: `Before restoring ${backup.name}`.slice(0, 120),
                reason: "pre_restore",
                storageIds: [null],
                relayId: relay.id,
                requestedMaxBytes: null,
                targetId: destination.id,
                taskId: randomUUID(),
              }),
          "Hearth could not reserve the safety backup."
        )
      : null
    const restore = yield* mapCliBackupFailure(
      reserveBackupRestoreEffect({
        backupId: backup.id,
        dependsOnTaskId: safety?.taskId ?? null,
        requestedBy: principal.user.id,
        target: destination,
        taskId: randomUUID(),
      }),
      "Hearth could not reserve the restore."
    )
    yield* Effect.sync(() => publishBackupChange(relay.id, backup.id))
    if (safety) {
      yield* Effect.sync(() => publishBackupChange(relay.id, safety.backupId))
    }
    const relayAccepted = yield* enqueueCliBackupEffect(
      principal,
      relay,
      safety ?? restore
    )
    return cliRestoreBackupResponseSchema.parse({
      relayAccepted,
      restoreTaskId: restore.taskId,
      safetyBackupId: safety?.backupId ?? null,
    })
  }
)

export const deleteCliBackupEffect = Effect.fn("cli.api.backups.delete")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    yield* requireCliWrite(principal)
    const input = yield* parseInput(cliDeleteBackupRequestSchema, unknownInput)
    if (input.confirmation !== input.backupId) {
      return yield* forbidden(
        "The backup confirmation did not match the requested backup."
      )
    }
    const { backup } = yield* loadCliBackupForAction(
      principal,
      input.backupId,
      "backup.delete"
    )
    const relay = yield* requiredRelay(backup.relayId)
    const reservation = yield* mapCliBackupFailure(
      reserveBackupDeleteEffect({
        backupId: backup.id,
        requestedBy: principal.user.id,
        taskId: randomUUID(),
      }),
      "Hearth could not reserve backup deletion."
    )
    yield* Effect.sync(() => publishBackupChange(relay.id, backup.id))
    // Only the record went: another backup still shares the archive, or
    // nothing can read what it named any more. A backup still being made
    // is deleted once its create, asked to stop, has ended.
    const relayAccepted =
      reservation.kind === "removed"
        ? true
        : reservation.kind === "waiting"
          ? yield* Effect.tryPromise(() =>
              cancelCreateForDelete(
                relay,
                reservation.createTaskId,
                cliRelaySubject(principal)
              )
            ).pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false))
            )
          : yield* enqueueCliBackupEffect(
              principal,
              relay,
              reservation.dispatch
            )
    return cliDeleteBackupResponseSchema.parse({
      backupId: backup.id,
      relayAccepted,
    })
  }
)

export const getCliBackupDownloadEffect = Effect.fn("cli.api.backups.download")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    const input = yield* parseInput(
      cliBackupDownloadRequestSchema,
      unknownInput
    )
    const { backup } = yield* loadCliBackupForAction(
      principal,
      input.backupId,
      "backup.download"
    )
    const artifact =
      backup.artifacts.find(
        (candidate) =>
          candidate.status === "available" && candidate.storageId === null
      ) ??
      backup.artifacts.find((candidate) => candidate.status === "available")
    if (backup.status !== "available" || !artifact) {
      return yield* cliConflict("The backup is not available for download.")
    }
    if (backup.artifactKind === "restic_snapshot") {
      const reserved = yield* mapCliBackupFailure(
        reserveBackupExportEffect({
          backupId: backup.id,
          format: input.format,
          replaceFailed: !input.poll,
          requestedBy: principal.user.id,
          requireFullTtl: !input.poll,
          taskId: randomUUID(),
          ttlMs: 300_000,
        }),
        "Hearth could not prepare the snapshot export."
      )
      if (reserved.kind === "dispatch") {
        const relay = yield* requiredRelay(backup.relayId)
        yield* Effect.sync(() => publishBackupChange(relay.id, backup.id))
        yield* enqueueCliBackupEffect(principal, relay, reserved.dispatch)
        return cliBackupDownloadResponseSchema.parse({
          status: "preparing",
          taskId: reserved.dispatch.taskId,
        })
      }
      const remainingSeconds = Math.max(
        1,
        Math.min(300, Math.floor((reserved.expiresAt - Date.now()) / 1_000))
      )
      const relay = yield* requiredRelay(backup.relayId)
      const signed = yield* Effect.tryPromise({
        try: () =>
          signLocalBackupDownload(
            relay,
            backup,
            reserved.filename,
            cliRelaySubject(principal),
            remainingSeconds
          ),
        catch: (cause) =>
          CliAccessError.make({
            code: "relay_unavailable",
            message: "Hearth could not sign the Relay download.",
            retryable: true,
            cause,
          }),
      })
      return cliBackupDownloadResponseSchema.parse({
        ...signed,
        filename: reserved.filename,
        status: "ready",
      })
    }
    const filename = artifact.filename ?? backup.filename
    if (!filename) {
      return yield* cliConflict("The backup is not available for download.")
    }
    if (!artifact.storageId) {
      if (artifact.objectKey) {
        return yield* cliConflict("The local backup metadata is invalid.")
      }
      const relay = yield* requiredRelay(backup.relayId)
      const signed = yield* Effect.tryPromise({
        try: () =>
          signLocalBackupDownload(
            relay,
            backup,
            filename,
            cliRelaySubject(principal),
            300
          ),
        catch: (cause) =>
          CliAccessError.make({
            code: "relay_unavailable",
            message: "Hearth could not sign the Relay download.",
            retryable: true,
            cause,
          }),
      })
      return cliBackupDownloadResponseSchema.parse({
        ...signed,
        filename,
        status: "ready",
      })
    }
    if (!artifact.objectKey) {
      return yield* cliConflict("The S3 backup metadata is invalid.")
    }
    const objectKey = artifact.objectKey
    const storage = yield* mapCliBackupFailure(
      loadBackupStorageCredentialEffect(artifact.storageId),
      "Hearth could not load the backup destination."
    )
    if (!storage)
      return yield* cliNotFound("The backup destination was not found.")
    const signed = yield* mapCliBackupFailure(
      signS3BackupDownload(storage, objectKey, filename, 300),
      "Hearth could not sign the S3 download."
    )
    return cliBackupDownloadResponseSchema.parse({
      ...signed,
      filename,
      status: "ready",
    })
  }
)

export const createCliServerEffect = Effect.fn("cli.api.servers.create")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    yield* requireCliWrite(principal)
    const input = yield* parseInput(cliCreateServerRequestSchema, unknownInput)
    const relay = yield* requiredRelay(input.relayId)
    yield* requireRelayPermissionEffect({
      user: principal.user,
      relayId: relay.id,
      permission: "instance.create",
    })
    const brick = yield* resolveBrickSource(input.brick, principal)
    const limits = relayResourceLimitsRequest(
      cliResourceLimitsInput(input, undefined)
    )
    const result = yield* relayRpcEffect(
      relay,
      "instance.create",
      {
        ...limits,
        name: input.name,
        recipe: brick.source,
        ...(brick.recipeDefinition
          ? { recipeDefinition: brick.recipeDefinition }
          : {}),
        start: input.start,
        variables: input.variables,
      },
      principal,
      360_000
    )
    const instance = relayInstanceSchema.parse(result)
    // The server exists on the Relay now; a failed record only delays its
    // directory row until Hearth next reconciles, so it does not fail the
    // request.
    yield* recordCreatedInstanceEffect(
      relay.id,
      instance,
      principal.user.id
    ).pipe(
      Effect.retry(Schedule.exponential(100).pipe(Schedule.upTo({ times: 3 }))),
      Effect.catch((error) =>
        logException(error, {
          operation: "cli.api.servers.recordCreated",
          attributes: { "relay.id": relay.id, "instance.id": instance.id },
        })
      )
    )
    yield* invalidateRelayCache(relayCachePolicy.snapshot(relay.id))
    yield* Effect.tryPromise({
      try: () => provisionInstanceDomainBestEffort(instance, relay.id),
      catch: () => undefined,
    }).pipe(Effect.ignore)
    return cliServerMutationResponseSchema.parse({
      relayId: relay.id,
      server: cliServerMetadata(instance),
    })
  }
)

export const updateCliServerStartupEffect = Effect.fn(
  "cli.api.servers.startup.update"
)(function* (principal: CliPrincipal, unknownInput: unknown) {
  yield* requireCliWrite(principal)
  const input = yield* parseInput(
    cliUpdateServerStartupRequestSchema,
    unknownInput
  )
  const hasConfigurationInput =
    input.brick !== undefined || Object.keys(input.variables).length > 0
  const { instance, relay } = yield* loadAuthorizedInstance(
    principal,
    input,
    hasConfigurationInput
      ? "instance.configuration.read"
      : "instance.limits.write"
  )
  const brick = input.brick
    ? yield* resolveBrickSource(input.brick, principal)
    : undefined
  const variables = brick
    ? input.variables
    : { ...instance.variables, ...input.variables }
  let recipeDefinition = brick?.recipeDefinition
  // CLIs before resource limits set memory with the Brick's variable.
  let legacyMemoryBytes: number | undefined
  if (hasConfigurationInput) {
    if (!instance.brickSource)
      return yield* cliConflict("This server has no Brick recipe.")
    const previousRecipe = yield* loadCliStartupRecipeEffect(
      relay,
      instance.brickSource,
      instance.brickSnapshotSha256,
      principal
    )
    const nextRecipe =
      recipeDefinition ??
      (brick && brick.source !== instance.brickSource
        ? yield* loadCliStartupRecipeEffect(
            relay,
            brick.source,
            undefined,
            principal
          )
        : previousRecipe)
    // Send the recipe we authorized so a mutable custom source cannot change
    // its resource limits between the permission check and reconfiguration.
    if (brick) recipeDefinition = nextRecipe
    const configurationChanged =
      Boolean(brick) ||
      startupConfigurationChanged(
        previousRecipe,
        nextRecipe,
        instance.variables ?? {},
        variables
      )
    const memoryVariable = brickMemoryInput(nextRecipe)
    const legacyMemory =
      memoryVariable && Object.hasOwn(input.variables, memoryVariable)
        ? dockerMemoryBytes(String(input.variables[memoryVariable]))
        : null
    if (legacyMemory !== null) legacyMemoryBytes = legacyMemory
    // Any limit on the command needs limits authority, even an unchanged one.
    const limitsChanged =
      Object.keys(cliResourceLimitsInput(input, legacyMemoryBytes)).length >
        0 ||
      startupResourceLimitsChanged(
        previousRecipe,
        nextRecipe,
        instance.variables ?? {},
        variables
      )
    if (configurationChanged)
      yield* authorizeTarget(principal, input, "instance.configuration.write")
    if (limitsChanged)
      yield* authorizeTarget(principal, input, "instance.limits.write")
    // An unchanged request still rebuilds the container and needs write access.
    if (!configurationChanged && !limitsChanged)
      yield* authorizeTarget(
        principal,
        input,
        "instance.configuration.write"
      ).pipe(
        Effect.catchTag("CliAccessError", (cause) =>
          cause.code === "forbidden"
            ? authorizeTarget(principal, input, "instance.limits.write")
            : Effect.fail(cause)
        )
      )
  }
  const powerPermission = startupPowerPermission(instance, input)
  if (powerPermission) yield* authorizeTarget(principal, input, powerPermission)
  const limits = relayResourceLimitsRequest(
    cliResourceLimitsInput(input, legacyMemoryBytes)
  )
  const result = yield* relayRpcEffect(
    relay,
    "instance.startup.write",
    {
      ...limits,
      instanceId: instance.id,
      ...(brick
        ? {
            recipe: brick.source,
            ...(recipeDefinition ? { recipeDefinition } : {}),
          }
        : {}),
      start: input.start,
      variables,
    },
    principal,
    360_000
  )
  const updated = relayInstanceSchema.parse(result)
  yield* invalidateRelayCache(relayCachePolicy.snapshot(relay.id))
  yield* Effect.tryPromise({
    try: () => provisionInstanceDomainBestEffort(updated, relay.id),
    catch: () => undefined,
  }).pipe(Effect.ignore)
  return cliServerMutationResponseSchema.parse({
    relayId: relay.id,
    server: cliServerMetadata(updated),
  })
})

export const deleteCliServerEffect = Effect.fn("cli.api.servers.delete")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    yield* requireCliWrite(principal)
    const input = yield* parseInput(cliDeleteServerRequestSchema, unknownInput)
    const relay = yield* authorizeTarget(principal, input, "instance.delete")
    yield* authorizeTarget(principal, input, "backup.create")
    // As deleting it in the browser asks: its name, and the password.
    yield* requireDeleteConfirmationEffect({
      confirmation: input.confirmation,
      name: yield* instanceDeletionNameEffect(relay, input.instanceId),
      password: input.password,
      user: principal.user,
    }).pipe(
      Effect.catchTag("AuthenticationError", (error) =>
        Effect.fail(forbidden(error.message))
      ),
      Effect.catchTag("PasswordAttemptsError", (error) =>
        Effect.fail(
          CliAccessError.make({
            code: "rate_limited",
            message: error.message,
            retryable: true,
          })
        )
      )
    )
    yield* Effect.tryPromise({
      try: async () =>
        awaitResourceDeletion(
          await requestResourceDeletion({
            finalBackup: true,
            kind: "instance",
            relayId: relay.id,
            resourceId: input.instanceId,
            storageId: input.storageId,
            user: principal.user,
          })
        ),
      catch: (cause) => cause,
    })
    const deleted = { deleted: true as const, instanceId: input.instanceId }
    return { ...deleted, relayId: relay.id }
  }
)

export const uploadCliFileFromUrlEffect = Effect.fn("cli.api.files.uploadUrl")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    yield* requireCliWrite(principal)
    const input = yield* parseInput(
      cliRemoteFileUploadRequestSchema,
      unknownInput
    )
    const relay = yield* authorizeTarget(
      principal,
      input,
      "instance.files.write"
    )
    const result = yield* relayRpcEffect(
      relay,
      "instance.files.upload-url",
      relayRemoteUploadInput(input),
      principal,
      360_000
    )
    const uploaded = cliRemoteFileUploadResponseSchema.parse(
      relayRemoteFileUploadResultSchema.parse(result)
    )
    yield* invalidateRelayCache(
      relayCachePolicy.tree(relay.id, input.instanceId)
    )
    return uploaded
  }
)

export function cliActivityResponse(
  entries: ReadonlyArray<Readonly<Record<string, unknown>>>,
  limit: number
) {
  const safeEntries = entries.slice(0, limit).map((entry) => {
    const { rawEvent, ...safeEntry } = entry
    void rawEvent
    return safeEntry
  })
  return cliActivityResponseSchema.parse({ entries: safeEntries })
}

function relayRemoteUploadInput(
  input: z.infer<typeof cliRemoteFileUploadRequestSchema>
) {
  return relayRemoteFileUploadSchema.parse({
    instanceId: input.instanceId,
    path: input.path,
    url: input.url,
  })
}

export function cliPowerResponse(
  action: z.infer<typeof cliPowerRequestSchema>["action"],
  instance: Pick<
    z.infer<typeof relayInstanceSchema>,
    "desiredState" | "id" | "name" | "observedState"
  >,
  relayId: string
) {
  return cliPowerResponseSchema.parse({
    action,
    instance: {
      desiredState: instance.desiredState,
      id: instance.id,
      name: instance.name,
      observedState: instance.observedState,
    },
    relayId,
  })
}

// The same change a page makes (`instance.power`): it takes the server's
// lanes, provisions its domains when it starts, and tells open pages. The
// CLI names game servers, so anything else by that ID is none to it.
export const performCliPowerActionEffect = Effect.fn("cli.api.power")(
  function* (principal: CliPrincipal, unknownInput: unknown) {
    yield* requireCliWrite(principal)
    const input = yield* parseInput(cliPowerRequestSchema, unknownInput)
    const located = yield* InstanceDirectory.use((directory) =>
      directory.find(input.instanceId)
    )
    if (
      Option.isNone(located) ||
      located.value.kind !== "server" ||
      located.value.relayId !== input.relayId
    ) {
      return yield* CliAccessError.make({
        code: "not_found",
        message: "Game server not found",
        retryable: false,
      })
    }
    const answer = yield* runOperation(
      instancePower,
      { action: input.action, id: input.instanceId },
      { credentialId: principal.credentialId, user: principal.user }
    ).pipe(Effect.mapError(cliOperationFailure))
    if (answer.kind !== "server") {
      return yield* Effect.die(
        new Error("A game server's power answered as another kind's")
      )
    }
    return cliPowerResponse(input.action, answer.server, answer.server.relayId)
  }
)

export const sendCliConsoleCommandEffect = Effect.fn("cli.api.console.write")(
  function* (
    principal: CliPrincipal,
    input: { command: string; instanceId: string; relayId: string }
  ) {
    yield* requireCliWrite(principal)
    const relay = yield* authorizeTarget(
      principal,
      input,
      "instance.console.write"
    )
    const result = yield* relayRpcEffect(
      relay,
      "instance.console.write",
      { command: input.command, instanceId: input.instanceId },
      principal,
      undefined,
      cliConsoleRelayFailure
    )
    return relayConsoleCommandResultSchema.parse(result)
  }
)

export const getCliConsoleHistoryEffect = Effect.fn("cli.api.console.history")(
  function* (
    principal: CliPrincipal,
    input: { instanceId: string; limit: number; relayId: string }
  ) {
    const relay = yield* authorizeTarget(
      principal,
      input,
      "instance.console.read"
    )
    const result = yield* relayRpcEffect(
      relay,
      "instance.console.history",
      { instanceId: input.instanceId, limit: input.limit },
      principal
    )
    return relayConsoleSchema.parse(result)
  }
)

export const authorizeCliConsoleStreamEffect = Effect.fn(
  "cli.api.console.stream.authorize"
)(function* (
  principal: CliPrincipal,
  input: { instanceId: string; relayId: string }
) {
  yield* authorizeTarget(principal, input, "instance.console.read")
})

export const getCliFileTreeEffect = Effect.fn("cli.api.files.list")(function* (
  principal: CliPrincipal,
  unknownInput: unknown
) {
  const input = yield* parseInput(cliFileTargetSchema, unknownInput)
  const relay = yield* authorizeTarget(principal, input, "instance.files.read")
  const result = yield* relayRpcEffect(
    relay,
    "instance.files.list",
    { instanceId: input.instanceId },
    principal
  )
  const tree = relayFileTreeSchema.parse(result)
  const prefix = input.path === "." ? "" : input.path.replace(/\/$/u, "")
  return {
    ...tree,
    paths: prefix
      ? tree.paths.filter(
          (path) => path === prefix || path.startsWith(`${prefix}/`)
        )
      : tree.paths,
  }
})

export const readCliFileEffect = Effect.fn("cli.api.files.read")(function* (
  principal: CliPrincipal,
  unknownInput: unknown
) {
  const input = yield* parseInput(cliFileTargetSchema, unknownInput)
  const relay = yield* authorizeTarget(principal, input, "instance.files.read")
  const result = yield* relayRpcEffect(
    relay,
    "instance.files.read",
    { instanceId: input.instanceId, path: input.path },
    principal
  )
  return relayFileContentSchema.parse(result)
})

export const writeCliFileEffect = Effect.fn("cli.api.files.write")(function* (
  principal: CliPrincipal,
  unknownInput: unknown
) {
  yield* requireCliWrite(principal)
  const input = yield* parseInput(cliFileWriteRequestSchema, unknownInput)
  const relay = yield* authorizeTarget(principal, input, "instance.files.write")
  const result = yield* relayRpcEffect(
    relay,
    "instance.files.write",
    {
      content: input.content,
      expectedModifiedAt: input.expectedModifiedAt,
      instanceId: input.instanceId,
      path: input.path,
    },
    principal,
    CLI_RELAY_LONG_OPERATION_TIMEOUT_MS
  )
  return relayFileContentSchema.parse(result)
})

export const getCliSftpConnectionEffect = Effect.fn("cli.api.sftp")(function* (
  principal: CliPrincipal,
  input: { instanceId: string; relayId: string }
) {
  const relay = yield* authorizeTarget(
    principal,
    input,
    "instance.sftp.connect"
  )
  const value = yield* relayRpcEffect(relay, "relay.snapshot", {}, principal)
  const snapshot = yield* parseRelaySnapshot(value)
  const exists = snapshot.instances.some(
    (instance) => instance.id === input.instanceId
  )
  if (!exists || !snapshot.relay?.sftp) {
    return yield* CliAccessError.make({
      code: "sftp_unavailable",
      message: "SFTP is not configured for this server's Relay.",
      retryable: false,
    })
  }
  const unavailableMessage = cliSftpUnavailableMessage(snapshot.relay.sftp)
  if (unavailableMessage) {
    return yield* CliAccessError.make({
      code: "sftp_unavailable",
      message: unavailableMessage,
      retryable: false,
    })
  }
  return cliSftpConnectionResponse(
    snapshot.relay.sftp,
    input.instanceId,
    principal.user.email
  )
})

function cliSftpUnavailableMessage(
  connection: RelaySftpConnection
): string | null {
  if (connection.publication === "not_published") {
    return `Relay SFTP port ${connection.port}/tcp is not published by Docker. Publish the port and retry.`
  }
  return null
}

export function cliSftpConnectionResponse(
  connection: RelaySftpConnection,
  instanceId: string,
  username: string
) {
  return cliSftpResponseSchema.parse({
    host: connection.host,
    hostKeyFingerprint: connection.hostKeyFingerprint,
    port: connection.port,
    root: `/${instanceId}`,
    username,
  })
}

const loadCliBackupCatalogEffect = Effect.fn("cli.api.backups.catalog")(
  function* () {
    return yield* mapCliBackupFailure(
      listBackupCatalogEffect(),
      "Hearth could not load backups."
    )
  }
)

const authorizeCliBackupCreateTarget = Effect.fn(
  "cli.api.backups.create.authorize"
)(function* (
  principal: CliPrincipal,
  input: z.infer<typeof cliCreateBackupRequestSchema>
) {
  if (input.targetKind === "platform") {
    if (!isPlatformAdmin(principal.user)) {
      return yield* forbidden(
        "Platform backups require platform administrator access."
      )
    }
    return yield* requiredRelay(input.relayId)
  }
  if (input.targetKind === "instance") {
    const { relay } = yield* loadAuthorizedInstance(
      principal,
      { instanceId: input.targetId, relayId: input.relayId },
      "backup.create"
    )
    return relay
  }
  const relay = yield* requiredRelay(input.relayId)
  yield* requireRelayPermissionEffect({
    databaseId: input.targetId,
    permission: "backup.create",
    relayId: relay.id,
    user: principal.user,
  }).pipe(
    Effect.catchTag("PermissionDeniedError", (cause) =>
      CliAccessError.make({
        code: "forbidden",
        message: cause.message,
        retryable: false,
      })
    )
  )
  const records = yield* mapCliBackupFailure(
    listManagedDatabaseRecordsEffect(),
    "Hearth could not inspect managed databases."
  )
  const database = records.find(
    (record) =>
      record.relayId === relay.id && record.databaseId === input.targetId
  )
  if (!database) {
    return yield* cliNotFound("The requested database was not found.")
  }
  if (!cliDatabaseSupportsLogicalBackups(database)) {
    return yield* cliConflict(
      `${database.engine} logical backups are not supported yet`
    )
  }
  return relay
})

function cliDatabaseSupportsLogicalBackups(database: {
  engine: Parameters<typeof databaseEngineSupportsLogicalBackups>[0]
}): boolean {
  return databaseEngineSupportsLogicalBackups(database.engine)
}

const validateCliBackupStorage = Effect.fn("cli.api.backups.storage.authorize")(
  function* (
    principal: CliPrincipal,
    input: {
      relayId: string
      storageId: string | null
    } & (
      | { targetKind: "instance" | "database"; targetId: string }
      | { targetKind: "platform" }
    )
  ) {
    if (!input.storageId) return
    const storage = yield* mapCliBackupFailure(
      loadBackupStorageEffect(input.storageId),
      "Hearth could not load the backup destination."
    )
    const use = backupDestinationUse(storage, {
      platformTarget: input.targetKind === "platform",
      userId: principal.user.id,
    })
    if (use === "unavailable" || use === "platform_only") {
      return yield* forbidden("The backup destination is unavailable.")
    }
    // A user-controlled destination exports backup contents outside Kiln.
    if (use === "personal" && input.targetKind !== "platform") {
      yield* requireRelayPermissionEffect({
        user: principal.user,
        relayId: input.relayId,
        ...(input.targetKind === "instance"
          ? { instanceId: input.targetId }
          : { databaseId: input.targetId }),
        permission: "backup.download",
      }).pipe(
        Effect.catchTag("PermissionDeniedError", (cause) =>
          CliAccessError.make({
            code: "forbidden",
            message: cause.message,
            retryable: false,
          })
        )
      )
    }
  }
)

const loadCliBackupForAction = Effect.fn("cli.api.backups.action.authorize")(
  function* (
    principal: CliPrincipal,
    backupId: string,
    permission: BackupAction
  ) {
    const backup = (yield* loadCliBackupCatalogEffect()).find(
      (candidate) => candidate.id === backupId
    )
    if (!backup)
      return yield* cliNotFound("The requested backup was not found.")
    const grants = isPlatformAdmin(principal.user)
      ? []
      : yield* listUserGrantsEffect(principal.user.id)
    if (!hasBackupPermission(principal.user, grants, backup, permission)) {
      return yield* forbidden(
        "You do not have permission to manage this backup."
      )
    }
    return { backup }
  }
)

const requireCliBackupPermission = Effect.fn(
  "cli.api.backups.target.authorize"
)(function* (
  principal: CliPrincipal,
  backup: BackupCatalogRecord,
  permission: AccessPermission,
  // The resource it's checked on: the backup's own unless another is named.
  target: BackupTarget = { id: backup.targetId, kind: backup.targetKind }
) {
  yield* requireRelayPermissionEffect({
    ...(target.kind === "instance"
      ? { instanceId: target.id }
      : { databaseId: target.id }),
    permission,
    relayId: backup.relayId,
    user: principal.user,
  }).pipe(
    Effect.catchTag("PermissionDeniedError", (cause) =>
      CliAccessError.make({
        code: "forbidden",
        message: cause.message,
        retryable: false,
      })
    )
  )
})

const enqueueCliBackupEffect = Effect.fn("cli.api.backups.enqueue")(function* (
  principal: CliPrincipal,
  relay: PersistedRelay,
  dispatch: BackupDispatch
) {
  const result = yield* Effect.result(
    Effect.tryPromise({
      try: () =>
        dispatchBackupTask(relay, dispatch, cliRelaySubject(principal)),
      catch: (cause) =>
        CliAccessError.make({
          code: "relay_unavailable",
          message: "The backup was saved but Relay did not accept it yet.",
          retryable: true,
          cause,
        }),
    })
  )
  return Result.isSuccess(result)
})

function mapCliBackupFailure<TResult, TError, TRequirements>(
  effect: Effect.Effect<TResult, TError, TRequirements>,
  fallbackMessage: string
) {
  return effect.pipe(
    Effect.mapError((cause) =>
      CliAccessError.make({
        code: "conflict",
        message: cause instanceof Error ? cause.message : fallbackMessage,
        retryable: false,
        cause,
      })
    )
  )
}

function cliBackupSummary(
  backup: BackupCatalogRecord,
  providerFor: (storageId: string) => string | null
) {
  // The CLI shows this as is; older CLIs reject new fields, so the
  // explanation travels in the message.
  const latest = backupLatestFailure(backup, providerFor)
  const failure = latest?.explained
  return {
    artifactKind: backup.artifactKind,
    backupMode: backup.backupMode,
    bytes: backup.bytes,
    createdAt: backup.createdAt,
    destinations: [
      ...new Set(
        backup.artifacts.map((artifact) =>
          artifact.storageId ? ("s3" as const) : ("local" as const)
        )
      ),
    ],
    filename: backup.filename,
    id: backup.id,
    name: backup.name,
    relayId: backup.relayId,
    status: backup.status,
    targetId: backup.targetId,
    targetKind: backup.targetKind,
    taskError: latest
      ? `${backup.taskKind === "delete" ? "Couldn't delete: " : ""}${
          failure
            ? `${failure.title}. ${failure.detail} (${failure.raw})`
            : latest.message
        }`
      : null,
    taskStatus: backup.taskStatus,
  }
}

function cliConflict(message: string) {
  return CliAccessError.make({
    code: "conflict",
    message,
    retryable: false,
  })
}

function cliNotFound(message: string) {
  return CliAccessError.make({
    code: "not_found",
    message,
    retryable: false,
  })
}

const authorizeTarget = Effect.fn("cli.api.target.authorize")(function* (
  principal: CliPrincipal,
  input: { instanceId: string; relayId: string },
  permission: AccessPermission
) {
  const relay = yield* requiredRelay(input.relayId)
  yield* requireRelayPermissionEffect({
    instanceId: input.instanceId,
    permission,
    relayId: relay.id,
    user: principal.user,
  }).pipe(
    Effect.catchTag("PermissionDeniedError", (cause) =>
      CliAccessError.make({
        code: "forbidden",
        message: cause.message,
        retryable: false,
      })
    )
  )
  return relay
})

const authorizeRelay = Effect.fn("cli.api.relay.authorize")(function* (
  principal: CliPrincipal,
  relayId: string,
  permission: AccessPermission
) {
  const relay = yield* requiredRelay(relayId)
  yield* requireRelayPermissionEffect({
    permission,
    relayId: relay.id,
    user: principal.user,
  }).pipe(
    Effect.catchTag("PermissionDeniedError", (cause) =>
      CliAccessError.make({
        code: "forbidden",
        message: cause.message,
        retryable: false,
      })
    )
  )
  return relay
})

const requiredRelay = Effect.fn("cli.api.relay.required")(function* (
  relayId: string
) {
  const relays = yield* listPersistedRelaysEffect()
  const relay = relays.find(
    (candidate) => candidate.enabled && candidate.id === relayId
  )
  if (!relay) {
    return yield* CliAccessError.make({
      code: "not_found",
      message: "The requested Relay was not found.",
      retryable: false,
    })
  }
  return relay
})

const loadAuthorizedInstance = Effect.fn("cli.api.instance.load")(function* (
  principal: CliPrincipal,
  input: { instanceId: string; relayId: string },
  permission: AccessPermission
) {
  const relay = yield* authorizeTarget(principal, input, permission)
  const snapshot = yield* relayRpcEffect(
    relay,
    "relay.snapshot",
    {},
    principal
  ).pipe(Effect.flatMap(parseRelaySnapshot))
  const instance = snapshot.instances.find(
    (candidate) => candidate.id === input.instanceId
  )
  if (!instance) {
    return yield* CliAccessError.make({
      code: "not_found",
      message: "The requested server was not found.",
      retryable: false,
    })
  }
  return { instance, relay }
})

const loadCliStartupRecipeEffect = Effect.fn("cli.api.startup.recipe")(
  function* (
    relay: PersistedRelay,
    source: string,
    snapshotSha256: string | undefined,
    principal: CliPrincipal
  ) {
    const value = yield* relayRpcEffect(
      relay,
      "brick.recipe",
      { source, ...(snapshotSha256 ? { snapshotSha256 } : {}) },
      principal
    )
    const {
      source: _source,
      iconSvg: _iconSvg,
      ...recipe
    } = yield* parseInput(brickSchema, value)
    return recipe satisfies BrickRecipe
  }
)

const resolveBrickSource = Effect.fn("cli.api.brick.resolve")(function* (
  brick: string,
  principal: CliPrincipal
) {
  if (/^https:\/\//iu.test(brick)) {
    if (!hasPlatformPermission(principal.user, "platform.bricks.add-custom")) {
      return yield* CliAccessError.make({
        code: "forbidden",
        message: "Custom Bricks require Bring your own Relay access.",
        retryable: false,
      })
    }
    return { source: brick }
  }
  const catalogs = yield* Effect.tryPromise({
    try: () => visibleBrickCatalogs(principal.user),
    catch: (cause) =>
      CliAccessError.make({
        code: "unexpected_error",
        message: "Hearth could not load the Brick catalogs.",
        retryable: true,
        cause,
      }),
  })
  // The CLI installs game servers.
  const matches = catalogs.flatMap((catalog) =>
    catalog.bricks.filter(
      (candidate) =>
        candidate.metadata.id === brick && candidate.kind === "game-server"
    )
  )
  if (matches.length === 0) {
    return yield* CliAccessError.make({
      code: "not_found",
      message: `Brick ${brick} is not available in your Hearth catalogs.`,
      retryable: false,
    })
  }
  if (matches.length > 1) {
    return yield* CliAccessError.make({
      code: "conflict",
      message: `Brick ${brick} is provided by more than one catalog. Use its HTTPS recipe URL.`,
      retryable: false,
    })
  }
  const selected = matches[0]!
  // A catalog Brick's icon is Hearth's to show; the Relay's recipe has no
  // place for it and refuses it, as creating one in Hearth's own pages
  // leaves it out.
  const { iconSvg: _iconSvg, source, ...recipeDefinition } = selected
  return { recipeDefinition, source }
})

function cliRelaySummary(
  relay: PersistedRelay,
  snapshot: z.infer<typeof relaySnapshotSchema> | null
) {
  return cliRelaySchema.parse({
    arch: snapshot?.node.arch ?? relay.nodeArch,
    canProvisionServers: snapshot?.node.canProvisionInstances ?? null,
    id: relay.id,
    name: relay.name,
    platform: snapshot?.node.platform ?? relay.nodePlatform,
    serverCount: snapshot?.instances.length ?? null,
    status: snapshot ? "connected" : "unreachable",
    version: snapshot?.node.version ?? relay.nodeVersion,
  })
}

/** The limits a CLI request sets; a missing field keeps the current one. */
function cliResourceLimitsInput(
  input: {
    cpuLimitMillis?: number | null
    diskLimitBytes?: number | null
    memoryLimitBytes?: number | null
  },
  legacyMemoryBytes: number | undefined
): ResourceLimitsInput {
  const memoryBytes = input.memoryLimitBytes ?? legacyMemoryBytes
  return {
    ...(input.cpuLimitMillis === undefined
      ? {}
      : { cpuMillis: input.cpuLimitMillis }),
    ...(input.diskLimitBytes === undefined
      ? {}
      : { diskBytes: input.diskLimitBytes }),
    ...(input.memoryLimitBytes === null
      ? { memoryBytes: null }
      : memoryBytes === undefined
        ? {}
        : { memoryBytes }),
  }
}

function cliServerMetadata(instance: z.infer<typeof relayInstanceSchema>) {
  return {
    brickId: instance.brickId ?? null,
    brickSource: safeCliBrickSource(instance.brickSource),
    connectAddress: instance.connectAddress,
    desiredState: instance.desiredState,
    // Older CLIs read 0 as no limit.
    diskLimitBytes: instance.limits.diskBytes ?? 0,
    game: instance.game,
    id: instance.id,
    implementation: instance.implementation,
    javaVersion: instance.javaVersion,
    memoryLimitBytes: instance.limits.memoryBytes ?? 0,
    name: instance.name,
    observedState: instance.observedState,
    stateReason: instance.stateReason,
    publicAddress:
      instance.publicHost && instance.publicPort
        ? `${instance.publicHost}:${instance.publicPort}`
        : null,
    lifecycle: instance.lifecycle,
    resources: instance.resources
      ? {
          cpuPercent: instance.resources.cpu.percent,
          memoryUsedBytes: instance.resources.memory.usedBytes,
          networkReceivedBytes:
            instance.resources.network?.receivedBytes ?? null,
          networkSentBytes: instance.resources.network?.sentBytes ?? null,
          sampledAt: instance.resources.sampledAt,
          storageUsedBytes: instance.resources.storage.usedBytes,
        }
      : null,
    version: instance.version,
  }
}

export function safeCliBrickSource(source: string | undefined): string | null {
  if (!source) return null
  return Result.try(() => {
    const url = new URL(source)
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.href
  }).pipe(Result.getOrNull)
}

function forbidden(message: string) {
  return CliAccessError.make({
    code: "forbidden",
    message,
    retryable: false,
  })
}

function relayRpcEffect(
  relay: PersistedRelay,
  operation: Parameters<typeof relayRpc>[1],
  payload: unknown,
  principal: CliPrincipal,
  timeoutMs?: number,
  onFailure: (cause: unknown) => CliAccessError = relayUnavailableFailure
) {
  return Effect.tryPromise({
    try: () =>
      relayRpc(
        relay,
        operation,
        payload,
        timeoutMs,
        cliRelaySubject(principal)
      ),
    catch: onFailure,
  })
}

// How an operation the CLI ran ended, as the CLI is told: refused for want
// of a permission, gone, busy, or failed on its Relay.
function cliOperationFailure(cause: unknown): CliAccessError {
  if (cause instanceof CliAccessError) return cause
  const tag =
    Predicate.hasProperty(cause, "_tag") && Predicate.isString(cause._tag)
      ? cause._tag
      : null
  const message = cause instanceof Error ? cause.message : null
  if (tag === "PermissionDeniedError") {
    return CliAccessError.make({
      code: "forbidden",
      message: message ?? "You do not have permission to perform this action",
      retryable: false,
    })
  }
  if (tag === "InstanceNotFoundError" || tag === "ResourceNotFoundError") {
    return CliAccessError.make({
      code: "not_found",
      message: message ?? "Not found",
      retryable: false,
    })
  }
  if (tag === "OperationBusyError") {
    return CliAccessError.make({
      code: "conflict",
      message: message ?? "Something else is changing this right now",
      retryable: true,
    })
  }
  return relayUnavailableFailure(cause)
}

function relayUnavailableFailure(cause: unknown): CliAccessError {
  return CliAccessError.make({
    code: "relay_unavailable",
    message:
      cause instanceof Error
        ? cause.message
        : "Hearth could not reach the Relay.",
    retryable: true,
    cause,
  })
}

function cliConsoleRelayFailure(cause: unknown): CliAccessError {
  if (!(cause instanceof RelayUnavailableError) || !cause.code) {
    return relayUnavailableFailure(cause)
  }
  return CliAccessError.make({
    code: "relay_operation_failed",
    detail: cause.message,
    message: "Relay could not send the console command.",
    ...(cause.requestId ? { requestId: cause.requestId } : {}),
    retryable: cause.retryable ?? false,
    cause,
  })
}

function parseRelaySnapshot(value: unknown) {
  return Effect.try({
    try: () => relaySnapshotSchema.parse(value),
    catch: (cause) =>
      CliAccessError.make({
        code: "relay_unavailable",
        message: "The Relay returned an invalid snapshot.",
        retryable: true,
        cause,
      }),
  })
}

function parseInput<TValue>(schema: z.ZodType<TValue>, value: unknown) {
  return Effect.try({
    try: () => schema.parse(value),
    catch: (cause) => cliInvalidRequest(cause),
  })
}

import { randomUUID } from "node:crypto"

import { Effect, type Duration } from "effect"

import {
  InvalidRequestError,
  PermissionDeniedError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import {
  backupTargetSupportsIncremental,
  databaseEngineSupportsLogicalBackups,
  relaySnapshotSchema,
  type BackupConsistency,
} from "@workspace/contracts"

import { loadBackupStorageEffect } from "@/backups/destinations/s3"
import {
  backupDestinationRefusal,
  backupDestinationUse,
} from "@/backups/destinations/use"
import {
  runningBackupsEffect,
  waitingToConfirmEffect,
  type BackupWork,
  type SameBackup,
} from "@/effect/backup-overlaps"
import {
  reserveBackupBatchEffect,
  type BackupCreateDispatch,
  type BackupCreateReservation,
  type WaitingBackup,
} from "@/effect/backups"
import { kilnInstallationId } from "@/effect/installation"
import { listManagedDatabaseRecordsEffect } from "@/effect/managed-databases"
import { promiseEffect } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin, requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { publishBackupChange } from "@/lib/backup-realtime.server"
import {
  dispatchBackupTask,
  reconcileRelayBackups,
} from "@/lib/backup-reconciliation"
import type { BackupAction } from "@/lib/backup-target-permissions"
import { relayRpc } from "@/lib/relay-connection"
import { activeRelay, type PersistedRelay } from "@/lib/relay-registry"
import { readRelayVolumes } from "@/lib/volume-reads.server"
import { backupStarters } from "@/server/backup-starters.server"
import {
  backupReader,
  requireAppsPermission,
  requireBackupTargetPermission,
} from "@/server/backup-target-access.server"

// A run: backups of several things, chosen together and started together.
// Each is a backup of its own, as if made alone, and they are reserved all
// or none, so a run never comes up short of one it was asked for without
// saying. What is chosen is what is backed up: a group picked in Hearth is
// sent as its members, never as itself.

/** One thing a run backs up. Kiln's own is `platform`, on the Relay it names. */
export interface BackupRunTarget {
  id: string
  kind: "database" | "instance" | "platform" | "volume"
  relayId: string
}

export interface BackupRunInput {
  /** For the volumes among them: live, or with what uses them stopped. */
  consistency: BackupConsistency
  /** For those of them that can be incremental; the rest are full. */
  mode?: "full" | "incremental" | undefined
  name: string
  storageIds: Array<string | null>
  targets: Array<BackupRunTarget>
}

/** Refuses an action on one of a run's targets this person may not take. */
export async function requireRunTargetPermission(
  user: AuthenticatedUser,
  target: BackupRunTarget,
  action: BackupAction
): Promise<void> {
  if (target.kind === "platform") {
    if (isPlatformAdmin(user)) return
    throw new PermissionDeniedError({
      message: "Platform backups require administrator access",
    })
  }
  if (target.kind === "volume") {
    return requireBackupTargetPermission(user, target.relayId, target, action)
  }
  return requireRelayPermission({
    permission: action,
    relayId: target.relayId,
    user,
    ...(target.kind === "database"
      ? { databaseId: target.id }
      : { instanceId: target.id }),
  })
}

// The destinations a run goes to, each one this person may use. A personal
// one exports what it is sent, so each target takes download too; Kiln's
// own backup goes only where the platform keeps its own.
async function requireRunStorage(
  user: AuthenticatedUser,
  data: BackupRunInput
): Promise<void> {
  // Kiln's own backup, when the run takes one, decides for the whole run.
  const platformTarget = data.targets.some(
    (target) => target.kind === "platform"
  )
  let personal = false
  for (const storageId of new Set(data.storageIds)) {
    if (storageId === null) continue
    const use = backupDestinationUse(
      await runAppEffect(
        "backups.loadSelectedStorage",
        loadBackupStorageEffect(storageId)
      ),
      { platformTarget, userId: user.id }
    )
    if (use === "unavailable" || use === "platform_only") {
      throw new InvalidRequestError({ message: backupDestinationRefusal(use) })
    }
    personal ||= use === "personal"
  }
  if (!personal) return
  for (const target of data.targets) {
    if (target.kind === "platform") continue
    await requireRunTargetPermission(user, target, "backup.download")
  }
}

// What backing up one of a run's targets takes, how, and where to.
function runWork(data: BackupRunInput, target: BackupRunTarget): BackupWork {
  // Stopped with volumes of its Relay, a database is dumped within their
  // stopped window: once the Apps that use them are stopped, so it and
  // their archives are taken while those Apps write nothing.
  const consistency =
    target.kind === "volume"
      ? data.consistency
      : target.kind === "database" &&
          data.consistency === "stopped" &&
          data.targets.some(
            ({ kind, relayId }) =>
              kind === "volume" && relayId === target.relayId
          )
        ? "stopped"
        : undefined
  return {
    ...(consistency ? { consistency } : {}),
    // Left unsaid, incremental, which goes to one destination.
    mode: data.mode ?? (data.storageIds.length > 1 ? "full" : "incremental"),
    relayId: target.relayId,
    storageIds: data.storageIds,
    targetId: target.kind === "platform" ? kilnInstallationId() : target.id,
    targetKind: target.kind,
  }
}

/**
 * Asks Relays what they hold now, as a backup a Relay's schedule began that
 * Hearth hasn't heard of. Answers the backups they say wait there; one that
 * doesn't answer in time says none do.
 */
export const hearOfBackupsEffect = Effect.fn("backups.hearFromRelays")(
  function* (relayIds: Iterable<string>, within: Duration.Input = "2 seconds") {
    const waiting = yield* Effect.forEach(
      new Set(relayIds),
      (relayId) =>
        promiseEffect(async () =>
          reconcileRelayBackups(await activeRelay(relayId))
        ).pipe(
          Effect.timeout(within),
          Effect.orElseSucceed((): ReadonlySet<string> => new Set())
        ),
      { concurrency: "unbounded" }
    )
    return new Set(waiting.flatMap((backupIds) => [...backupIds]))
  }
)

type Member = BackupWork &
  Pick<BackupCreateReservation, "artifactKind"> & { relay: PersistedRelay }

// What one Relay's share of a run reserves, once each target is checked
// as backing it up alone checks it.
async function relayMembers(
  user: AuthenticatedUser,
  subject: string,
  relay: PersistedRelay,
  targets: ReadonlyArray<BackupRunTarget>,
  data: BackupRunInput
): Promise<Array<Member>> {
  const of = <Kind extends BackupRunTarget["kind"]>(kind: Kind) =>
    targets.filter((target) => target.kind === kind)
  const members: Array<Member> = []
  const add = (target: BackupRunTarget, artifactKind: Member["artifactKind"]) =>
    members.push({ ...runWork(data, target), artifactKind, relay })

  const instances = of("instance")
  if (instances.length > 0) {
    const snapshot = relaySnapshotSchema.parse(
      await relayRpc(relay, "relay.snapshot", {}, 15_000, subject)
    )
    const known = new Set(snapshot.instances.map((instance) => instance.id))
    for (const target of instances) {
      if (!known.has(target.id))
        throw ResourceNotFoundError.make({
          message: "Server not found on this Relay",
          resource: "instance",
        })
      add(target, "archive")
    }
  }

  const volumes = of("volume")
  const databases = of("database")
  if (databases.length > 0) {
    const records = await runAppEffect(
      "backups.databaseTarget",
      listManagedDatabaseRecordsEffect()
    )
    for (const target of databases) {
      const database = records.find(
        (record) =>
          record.relayId === relay.id && record.databaseId === target.id
      )
      if (!database)
        throw ResourceNotFoundError.make({
          message: "Database not found on this Relay",
          resource: "database",
        })
      if (!databaseEngineSupportsLogicalBackups(database.engine)) {
        throw new InvalidRequestError({
          message: `${database.engine} logical backups are not supported yet`,
        })
      }
      add(target, "database_dump")
    }
  }

  if (volumes.length > 0 && data.consistency === "stopped") {
    // Every App that uses any of them stops, so each takes permission.
    const listing = await readRelayVolumes(relay, subject)
    if (!listing.protection.ready) {
      throw new StateConflictError({
        message: `The Relay doesn't know yet which Apps use these volumes${listing.protection.reason ? `: ${listing.protection.reason}` : ""}`,
      })
    }
    const users = new Set<string>()
    for (const { id } of volumes) {
      const volume = listing.volumes.find((candidate) => candidate.id === id)
      if (!volume)
        throw ResourceNotFoundError.make({
          message: "Volume not found on this Relay",
          resource: "volume",
        })
      for (const user of volume.users) users.add(user.appId)
    }
    await requireAppsPermission(
      user,
      relay.id,
      [...users],
      "instance.power.stop",
      "A stopped backup stops and starts every App that uses what it backs up; you need permission to stop each"
    )
  }
  for (const target of volumes) add(target, "tar_archive")
  for (const target of of("platform")) add(target, "platform_bundle")
  return members
}

/**
 * Backs up everything chosen as one run: each a backup of its own, reserved
 * together or not at all, and started together. The volumes of a stopped
 * run on one Relay share one stopped window there, so every App that uses
 * any of them stops once, and its databases there are dumped within it.
 *
 * One whose same backup already waits to start isn't backed up twice: the
 * run counts that one as its own, and `waiting` says which those are. Its
 * Relay is asked first whether it still waits; while that can't be asked,
 * another is made.
 */
export async function createBackupRunHandler(
  user: AuthenticatedUser,
  data: BackupRunInput,
  subject: string
) {
  for (const target of data.targets) {
    await requireRunTargetPermission(user, target, "backup.create")
  }
  if (
    data.mode === "incremental" &&
    !data.targets.some(({ kind }) => backupTargetSupportsIncremental(kind))
  ) {
    throw new InvalidRequestError({
      message: "None of these can be backed up incrementally",
    })
  }
  await requireRunStorage(user, data)
  const members: Array<Member> = []
  for (const relayId of new Set(data.targets.map((target) => target.relayId))) {
    members.push(
      ...(await relayMembers(
        user,
        subject,
        await activeRelay(relayId),
        data.targets.filter((target) => target.relayId === relayId),
        data
      ))
    )
  }
  // One backup alone is no run; several are kept together by its ID.
  const batchId = members.length > 1 ? randomUUID() : undefined
  // How many of a Relay's share its stopped window waits for.
  const stopped = (relayId: string) =>
    members.filter(
      (member) =>
        member.relay.id === relayId && member.consistency === "stopped"
    ).length
  const reader = await backupReader(user)
  // Worth the wait only when there may be one to share.
  const { confirmed, unconfirmed } = await runAppEffect(
    "backups.confirmWaiting",
    Effect.gen(function* () {
      const waiting = yield* waitingToConfirmEffect(members, reader)
      const confirmed = yield* hearOfBackupsEffect(
        waiting.map(({ relayId }) => relayId),
        "5 seconds"
      )
      return {
        confirmed,
        unconfirmed: new Set(
          waiting.flatMap(({ backupId }) =>
            confirmed.has(backupId) ? [] : [backupId]
          )
        ),
      }
    })
  )
  const taken = await runAppEffect(
    "backups.reserveRun",
    reserveBackupBatchEffect(
      members.map(({ relay, ...member }) => ({
        ...member,
        backupId: randomUUID(),
        ...(batchId ? { batchId, batchSize: stopped(relay.id) } : {}),
        createdBy: user.id,
        exclude: [],
        name: data.name,
        requestedMaxBytes: null,
        taskId: randomUUID(),
      })),
      { reader, unconfirmed }
    )
  )
  const reserved: Array<{
    input: BackupCreateDispatch
    relay: PersistedRelay
  }> = []
  const waiting: Array<WaitingBackup> = []
  taken.forEach((backup, index) => {
    if (backup.kind === "waiting") waiting.push(backup)
    else reserved.push({ input: backup, relay: members[index]!.relay })
  })
  for (const { input, relay } of reserved) {
    publishBackupChange(relay.id, input.backupId)
  }
  const dispatched = await Promise.allSettled(
    reserved.map(({ input, relay }) =>
      dispatchBackupTask(relay, input, subject)
    )
  )
  return {
    backupIds: taken.map(({ backupId }) => backupId),
    batchId: batchId ?? null,
    // Each by its Relay's own word, as a running one may be cancelled for it.
    relayAccepted:
      dispatched.every(
        (result) => result.status === "fulfilled" && result.value
      ) && waiting.every(({ backupId }) => confirmed.has(backupId)),
    waiting: waiting.map(({ backupId, name }) => ({ backupId, name })),
  }
}

/** A backup being made now, the same as one of those a run would make. */
export interface RunningBackup extends Omit<
  SameBackup,
  "createdBy" | "scheduleName" | "taskId"
> {
  /** Who or which schedule started it, where known. */
  startedBy: string | null
}

/**
 * What a run would make that is being made already, for someone to decide
 * whether theirs starts once those are done or in their place.
 */
export async function getRunningBackupsHandler(
  user: AuthenticatedUser,
  data: BackupRunInput
): Promise<Array<RunningBackup>> {
  for (const target of data.targets) {
    await requireRunTargetPermission(user, target, "backup.create")
  }
  const work = data.targets.map((target) => runWork(data, target))
  const reader = await backupReader(user)
  const running = await runAppEffect(
    "backups.running",
    Effect.gen(function* () {
      const known = yield* runningBackupsEffect(work, reader)
      if (known.length > 0) return known
      yield* hearOfBackupsEffect(data.targets.map(({ relayId }) => relayId))
      return yield* runningBackupsEffect(work, reader)
    })
  )
  const startedBy = await backupStarters(user, running)
  return running.map((found, index) => {
    const {
      createdBy: _createdBy,
      scheduleName: _name,
      taskId: _taskId,
      ...backup
    } = found
    return { ...backup, startedBy: startedBy[index] ?? null }
  })
}

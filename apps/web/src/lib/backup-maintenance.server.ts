import { randomUUID } from "node:crypto"

import { logException } from "@workspace/telemetry"
import { Cause, Clock, Effect, Fiber, Schedule } from "effect"

import {
  expiredBackupsEffect,
  scheduledBackupRelayIdsEffect,
} from "@/effect/backup-retention"
import { reserveBackupDeleteEffect } from "@/effect/backups"
import { warnOfOverdueKilnBackups } from "@/effect/kiln-backups"
import { promiseEffect } from "@/effect/promise"
import { forkAppWorker } from "@/effect/runtime"
import { backupKey } from "@/lib/backup-lanes"
import { publishBackupChange } from "@/lib/backup-realtime.server"
import { listPersistedRelaysEffect } from "@/lib/relay-registry"
import { outsideOperation } from "@/operations/current"
import { exclusive } from "@/operations/lanes"
import { inLanes } from "@/operations/operation"

// Looks after backups between runs: creates a fresh installation's daily
// Kiln backup once it can, catalogs what Relays backed up on their own, and
// deletes the backups each target's retention no longer keeps. It sweeps on
// an interval, and soon after a backup finishes or a retention changes.

const SWEEP_INTERVAL = "10 minutes"
// Coalesces the backups and edits that ask for a sweep around the same time.
const REQUESTED_SWEEP_DELAY_MS = 5_000
// A target long over its retention catches up over several sweeps.
const MAX_DELETES_PER_SWEEP = 50

declare global {
  var kilnBackupMaintenance: Fiber.Fiber<void> | undefined
  var kilnBackupRetentionRequest: ReturnType<typeof setTimeout> | undefined
}

const seedDefaultSchedule = Effect.fn("backupMaintenance.seedDefault")(
  function* () {
    const {
      oweLostSchedules,
      redeployUnacknowledgedSchedules,
      seedDefaultKilnBackupSchedule,
    } = yield* promiseEffect(
      () => import("@/server/schedule-deployment.server")
    )
    yield* promiseEffect(seedDefaultKilnBackupSchedule)
    yield* promiseEffect(oweLostSchedules)
    // Including the one just seeded, if its Relay didn't take it.
    yield* promiseEffect(redeployUnacknowledgedSchedules)
  }
)

// A Relay makes scheduled backups on its own; Hearth catalogs them when it
// next lists the Relay's backups, which retention needs first. The sweep
// reads each such Relay's whole journal, a page at a time, so a report
// Hearth refused before gets another look and a change passes missed is
// found.
const catalogScheduledBackups = Effect.fn("backupMaintenance.catalog")(
  function* () {
    const relayIds = new Set(yield* scheduledBackupRelayIdsEffect())
    const relays = (yield* listPersistedRelaysEffect()).filter(
      (relay) => relay.enabled && relayIds.has(relay.id)
    )
    const { reconcileRelayBackups } = yield* promiseEffect(
      () => import("@/lib/backup-reconciliation")
    )
    for (const relay of relays) {
      yield* promiseEffect(() =>
        reconcileRelayBackups(relay, undefined, { rescan: true })
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Couldn't list ${relay.name}'s backups`, cause)
        )
      )
    }
  }
)

const applyRetention = Effect.fn("backupMaintenance.applyRetention")(
  function* () {
    const expired = yield* expiredBackupsEffect(yield* Clock.currentTimeMillis)
    if (expired.length === 0) return
    const relays = new Map(
      (yield* listPersistedRelaysEffect()).map((relay) => [relay.id, relay])
    )
    const { dispatchBackupTask } = yield* promiseEffect(
      () => import("@/lib/backup-reconciliation")
    )
    // Only deletes that start count, so ones a disabled Relay or a restore
    // holds up never crowd out the rest.
    let started = 0
    for (const backup of expired) {
      if (started >= MAX_DELETES_PER_SWEEP) break
      const relay = relays.get(backup.relayId)
      if (!relay?.enabled) continue
      // Holding the backup, as a person deleting or restoring it does, so
      // retention waits for them rather than racing them.
      yield* inLanes(
        "backup.retention.delete",
        "Deleting this backup",
        [exclusive(backupKey(backup.backupId))],
        Effect.gen(function* () {
          // Fails when it's no longer deletable, such as mid-restore; a later
          // sweep looks again.
          const reservation = yield* reserveBackupDeleteEffect({
            backupId: backup.backupId,
            requestedBy: null,
            adminLimit: backup.adminLimit,
            taskId: randomUUID(),
          })
          started += 1
          publishBackupChange(relay.id, backup.backupId)
          // Undelivered, the delete waits queued; the Relay's next
          // reconciliation sends it. Retention only expires finished
          // backups, so none waits on a create.
          if (reservation.kind === "dispatch")
            yield* promiseEffect(() =>
              dispatchBackupTask(relay, reservation.dispatch)
            )
        })
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Retention couldn't delete backup ${backup.backupId} yet`,
            cause
          )
        )
      )
    }
  }
)

function logFailure(operation: string) {
  return Effect.catchCause((cause: Cause.Cause<unknown>) =>
    logException(Cause.squash(cause), { operation })
  )
}

const applyRetentionLogged = Effect.suspend(applyRetention).pipe(
  logFailure("backupMaintenance.applyRetention")
)

export function startBackupMaintenance(): void {
  const sweep = seedDefaultSchedule().pipe(
    logFailure("backupMaintenance.seedDefault"),
    Effect.andThen(
      promiseEffect(() => import("@/server/default-tag-schedules.server")).pipe(
        Effect.flatMap(({ seedDefaultTagSchedules }) =>
          seedDefaultTagSchedules()
        ),
        logFailure("backupMaintenance.seedDefaultTags")
      )
    ),
    Effect.andThen(
      catalogScheduledBackups().pipe(logFailure("backupMaintenance.catalog"))
    ),
    Effect.andThen(
      promiseEffect(async () => {
        const { ensureBackupRepositoryRoot } =
          await import("@/server/recovery-code.server")
        await ensureBackupRepositoryRoot()
      }).pipe(logFailure("backupMaintenance.passwords"))
    ),
    Effect.andThen(
      warnOfOverdueKilnBackups().pipe(
        logFailure("backupMaintenance.warnOverdue")
      )
    ),
    // Bucket copies still waiting to be seen, as after a restart or a
    // bucket that couldn't be asked: the sweep wakes the look, and doesn't
    // wait on the buckets.
    Effect.andThen(
      Effect.promise(() => import("@/lib/bucket-copy-checks.server")).pipe(
        Effect.map(({ requestBucketCopyChecks }) => requestBucketCopyChecks()),
        logFailure("backupMaintenance.bucketCopies")
      )
    ),
    Effect.andThen(applyRetentionLogged)
  )
  // The first sweep waits a little, so Relays have connected.
  globalThis.kilnBackupMaintenance ??= forkAppWorker(
    Effect.sleep("1 minute").pipe(
      Effect.andThen(
        sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)))
      ),
      Effect.asVoid
    )
  )
}

/**
 * Applies retention soon: after a backup finishes, or a target's retention
 * changes. Requests close together share one pass.
 */
export function requestBackupRetention(): void {
  if (globalThis.kilnBackupRetentionRequest) return
  // Asked for by an operation, such as changing a retention, which doesn't
  // wait for the sweep: it takes its own lanes.
  const timer = outsideOperation(() =>
    setTimeout(() => {
      globalThis.kilnBackupRetentionRequest = undefined
      forkAppWorker(applyRetentionLogged)
    }, REQUESTED_SWEEP_DELAY_MS)
  )
  timer.unref()
  globalThis.kilnBackupRetentionRequest = timer
}

export function stopBackupMaintenance(): Promise<void> {
  const worker = globalThis.kilnBackupMaintenance
  globalThis.kilnBackupMaintenance = undefined
  clearTimeout(globalThis.kilnBackupRetentionRequest)
  globalThis.kilnBackupRetentionRequest = undefined
  return worker ? Effect.runPromise(Fiber.interrupt(worker)) : Promise.resolve()
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => stopBackupMaintenance())
}

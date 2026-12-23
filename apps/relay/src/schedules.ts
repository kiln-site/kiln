import { access, readFile, rename, unlink } from "node:fs/promises"
import { resolve } from "node:path"

import { Data, Effect, Result, Schedule, Semaphore } from "effect"
import type { Fiber } from "effect"
import { z } from "zod"

import type { RelayBackupTask } from "@workspace/contracts"
import {
  nextScheduleOccurrence,
  resolveScheduleBackupName,
  relayScheduleProjectionSchema,
  scheduleActionAppliesToTarget,
  scheduleActionSupportsTarget,
  SCHEDULED_APP_BACKUP_GROUP_MAX,
  scheduledAppBackupGroup,
  scheduledBackupArtifactId,
  scheduledBackupId,
  scheduledBackupTaskId,
  scheduledBucketBackupReplySchema,
  scheduleDeterministicUuid,
  scheduleRunSchema,
  scheduleStableId,
  scheduleTargetKey,
  type RelayScheduleAction,
  type RelayScheduleProjection,
  type ScheduleActionAttempt,
  type ScheduleActionType,
  type ScheduledBucketBackupReply,
  type ScheduledBucketBackupRequest,
  type ScheduleRun,
} from "@workspace/contracts/schedules"

import type { ScheduledBackupInput } from "./backup-sharing.js"
import {
  legacyScheduleStateSchema,
  type RelayScheduleState,
  type ScheduleOccurrence,
} from "./effect/schedule-state.js"
import type {
  ContainerCommandResult,
  ContainerCommandTarget,
} from "./container-commands.js"
import { ensuringPromise, promiseEffect } from "./effect/promise.js"
import { LaneRejectedError } from "./operation-lanes.js"
import type { PowerResourceKind } from "./operation-plans.js"
import type { PowerAction } from "./resource-power.js"

type ScheduleTarget = RelayScheduleProjection["targets"][number]
type TargetScheduleAction = Exclude<RelayScheduleAction, { type: "wait" }>

interface TargetExecutionState {
  readonly activeKey: string | null
  readonly attempts: Array<ScheduleActionAttempt>
  /** The target's power intent when the occurrence began. */
  readonly powerIntent: string
  error: string | null
  failure: string | null
  /**
   * A command that may be running, recorded as unknown until it ends, so a
   * restart that interrupts it reports it that way.
   */
  inFlight: ScheduleActionAttempt | null
  missing: boolean
  readonly startedAt: number
  readonly target: ScheduleTarget
}

const scheduleBatchSize = 32
const scheduledBackupPollIntervalMs = 500
const scheduledBackupWaitTimeoutMs = 6 * 60 * 60 * 1_000
// How long a step waits for Hearth to send a bucket backup it took.
const scheduledBucketBackupArrivalTimeoutMs = 3 * 60 * 1_000
const maximumTimerDurationMs = 2_147_483_647
const targetExecutionConcurrency = 8
// How many times a command's record is tried again before it's refused.
const progressWriteRetries = 3
const scheduleTickIntervalMs = 1_000

class ScheduledBackupWaitError extends Data.TaggedError(
  "ScheduledBackupWaitError"
)<{
  readonly cause?: unknown
  readonly message: string
  readonly taskId: string
}> {}

// A backup a step would share rather than take its own can't stand for it:
// it was cancelled, as when someone starts theirs over, it had started
// before the step was due, or it never came.
class SharedBackupUnfitError extends Data.TaggedError(
  "SharedBackupUnfitError"
)<{ readonly taskId: string }> {}

const isUnfit = (cause: unknown) => cause instanceof SharedBackupUnfitError

/** A backup a step was given: its own, or one something else asked for. */
interface TakenBackup {
  readonly shared: boolean
  /** Its task here; one Hearth sends may still be on its way. */
  readonly task?: RelayBackupTask
  readonly taskId: string
}

/** Takes a step's backups, in the order the step names them. */
type TakeBackups = (shareNone: boolean) => Promise<ReadonlyArray<TakenBackup>>

/** What one backup step of an occurrence settles once, for all its targets. */
interface BackupStep {
  /** A backup serves the step if it started since then. */
  readonly dueAt: number
  /** Each backup's outcome for a stopped batch, by the batch's ID. */
  readonly served: Map<
    string,
    Promise<ReadonlyArray<Effect.Effect<void, unknown>>>
  >
  readonly together: StoppedTogether | null
}

class BucketBackupRefusedError extends Data.TaggedError(
  "BucketBackupRefusedError"
)<{
  readonly message: string
}> {}

export interface ScheduleManagerOptions {
  /**
   * The backups a step waits for, in the order asked: its own, queued, or
   * the same one already waiting or taken since `dueAt` in its place.
   */
  readonly takeBackups: (
    inputs: ReadonlyArray<ScheduledBackupInput>,
    dueAt: number
  ) => Promise<ReadonlyArray<RelayBackupTask>>
  readonly findInstance: (instanceId: string) => Promise<object | null>
  readonly findVolume: (volumeId: string) => Promise<object | null>
  readonly forkEffect?: (
    name: string,
    effect: Effect.Effect<void, never>
  ) => Fiber.Fiber<void, unknown>
  readonly getBackup: (taskId: string) => Promise<RelayBackupTask | null>
  /**
   * Asks Hearth to take a step's full backups to a bucket, whose keys only
   * Hearth holds, and answers each one's IDs as Hearth gave them. It
   * rejects, saying why, when no Hearth takes them.
   */
  readonly takeBucketBackups: (
    request: ScheduledBucketBackupRequest
  ) => Promise<ReadonlyArray<TakenBucketBackup>>
  readonly listAppIds: () => Promise<ReadonlySet<string>>
  readonly listDatabaseIds: () => Promise<ReadonlySet<string>>
  // Read per run: Hearth can give the Relay its installation ID at any time.
  readonly platformTargetId: () => string
  readonly reportError?: (message: string, cause: unknown) => void
  readonly relayId: string
  /**
   * Runs a command in a database's container or an App's service. It
   * rejects when the command didn't run, and otherwise answers with how it
   * went, which may be unknown.
   */
  readonly runContainerCommand: (
    target: ContainerCommandTarget,
    command: string
  ) => Promise<ContainerCommandResult>
  /**
   * Runs a power step unless someone changed the target's power since
   * `powerIntent` was read, in which case it rejects with a superseded
   * LaneRejectedError.
   */
  readonly runPower: (
    kind: PowerResourceKind,
    id: string,
    action: PowerAction,
    powerIntent: string
  ) => Promise<void>
  /**
   * A token that changes whenever someone changes a game server's, App's,
   * or database's power or replaces it, read when an occurrence begins.
   */
  readonly powerIntent: (kind: PowerResourceKind, id: string) => string
  /** A paused Relay runs no schedule actions; they're recorded as not run. */
  readonly isPaused: () => boolean
  readonly sendConsoleCommand: (
    instanceId: string,
    command: string
  ) => Promise<void>
  readonly state: RelayScheduleState
  readonly stateDirectory: string
}

export class ScheduleManager {
  readonly #activeTargets = new Set<string>()
  readonly #occurrenceFibers = new Set<Fiber.Fiber<void, unknown>>()
  readonly #options: ScheduleManagerOptions
  readonly #semaphore = Semaphore.makeUnsafe(1)
  readonly #bootAt = Date.now()
  /** Occurrences a restart cut short, to carry on once the Relay is up. */
  #unfinished: ReadonlyArray<ScheduleOccurrence> = []
  #nextRunAt: number | null | undefined
  #nextClaimAttemptAt = 0
  #claimFailures = 0

  private constructor(options: ScheduleManagerOptions) {
    this.#options = options
  }

  static async make(options: ScheduleManagerOptions) {
    const manager = new ScheduleManager(options)
    const path = resolve(options.stateDirectory, "schedules.json")
    const legacy = await readScheduleState(path)
    if (legacy) {
      await Effect.runPromise(options.state.importLegacy(legacy))
      // The import trusts any file it finds to be newer than SQLite, so the
      // Relay must not start with an imported file still in place. The first
      // archive is kept; a file an older Relay wrote after a downgrade is
      // already merged and is only retired.
      const archive = `${path}.migrated`
      await Effect.runPromise(
        promiseEffect(() => access(archive)).pipe(
          Effect.matchEffect({
            onSuccess: () => promiseEffect(() => unlink(path)),
            onFailure: (cause) =>
              hasErrorCode(cause, "ENOENT")
                ? promiseEffect(() => rename(path, archive))
                : Effect.fail(cause),
          })
        )
      )
    }
    manager.#unfinished = await Effect.runPromise(
      options.state.recoverRuns(manager.#bootAt)
    )
    return manager
  }

  run() {
    const unfinished = this.#unfinished
    this.#unfinished = []
    for (const { definition, scheduledAt } of unfinished) {
      this.#launchOccurrence(definition, scheduledAt)
    }
    return promiseEffect(() => this.#tick()).pipe(
      Effect.catch((cause) => Effect.sync(() => this.#claimFailed(cause))),
      Effect.andThen(Effect.sleep(`${scheduleTickIntervalMs} millis`)),
      Effect.forever
    )
  }

  close() {
    for (const fiber of this.#occurrenceFibers) fiber.interruptUnsafe()
    this.#occurrenceFibers.clear()
  }

  apply(projection: RelayScheduleProjection) {
    const input = relayScheduleProjectionSchema.parse(projection)
    const nextRunAt = input.enabled
      ? nextScheduleOccurrence(input.cron, Date.now()).getTime()
      : null
    return this.#serialized(async () => {
      const applied = await Effect.runPromise(
        this.#options.state.apply(input, nextRunAt)
      )
      this.#nextRunAt = undefined
      return applied
    })
  }

  remove(input: { revision: number; scheduleId: string }) {
    return this.#serialized(async () => {
      const removed = await Effect.runPromise(
        this.#options.state.remove({
          revision: z.number().int().positive().parse(input.revision),
          scheduleId: z.uuid().parse(input.scheduleId),
        })
      )
      this.#nextRunAt = undefined
      return removed
    })
  }

  runNow(input: { revision: number; scheduleId: string }) {
    return this.#serialized(async () => {
      if (this.#occurrenceFibers.size >= scheduleBatchSize) {
        throw new Error(
          "Relay schedule execution capacity reached; try again later"
        )
      }
      const occurrence = await Effect.runPromise(
        this.#options.state.runNow(
          {
            revision: z.number().int().positive().parse(input.revision),
            scheduleId: z.uuid().parse(input.scheduleId),
          },
          Date.now(),
          this.#options.relayId
        )
      )
      if ("error" in occurrence) throw new Error(occurrence.error)
      this.#launchOccurrence(occurrence.definition, occurrence.scheduledAt)
      return occurrence.run
    })
  }

  overview(
    scheduleIds?: ReadonlyArray<string>,
    options?: { readonly history?: boolean }
  ) {
    return Effect.runPromise(
      this.#options.state.overview(
        scheduleIds?.map((id) => z.uuid().parse(id)),
        options
      )
    )
  }

  finishedRuns(after: number) {
    return Effect.runPromise(this.#options.state.finishedRuns(after))
  }

  // Storage failures affect every schedule, so one backoff covers them all.
  #claimFailed(cause: unknown) {
    if (this.#claimFailures++ === 0) {
      this.#options.reportError?.("Relay schedule claim failed", cause)
    }
    this.#nextClaimAttemptAt =
      Date.now() +
      Math.min(60_000, 1_000 * 2 ** Math.min(this.#claimFailures - 1, 6))
  }

  #tick() {
    return this.#serialized(async () => {
      const now = Date.now()
      if (now < this.#nextClaimAttemptAt) return
      if (this.#nextRunAt === undefined) {
        this.#nextRunAt = await Effect.runPromise(
          this.#options.state.nextRunAt()
        )
      }
      if (this.#nextRunAt === null || this.#nextRunAt > now) {
        this.#claimFailures = 0
        return
      }
      this.#nextRunAt = undefined
      while (true) {
        const available = scheduleBatchSize - this.#occurrenceFibers.size
        if (available <= 0) return
        const due = await Effect.runPromise(
          this.#options.state.claimDue(
            now,
            this.#bootAt,
            this.#options.relayId,
            available
          )
        )
        for (const occurrence of due.occurrences) {
          if (occurrence.run.status === "running")
            this.#launchOccurrence(
              occurrence.definition,
              occurrence.scheduledAt
            )
        }
        if (due.failure) return this.#claimFailed(due.failure.cause)
        this.#claimFailures = 0
        if (!due.hasMore) return
      }
    })
  }

  #launchOccurrence(definition: RelayScheduleProjection, scheduledAt: number) {
    const effect = Effect.tryPromise({
      try: (signal) => this.#executeOccurrence(definition, scheduledAt, signal),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          const message = `Scheduled occurrence ${definition.id} failed`
          this.#options.reportError?.(message, cause)
        }).pipe(
          Effect.andThen(
            Effect.logError(`Scheduled occurrence ${definition.id} failed`, {
              cause,
              scheduleId: definition.id,
              scheduledAt,
            })
          )
        )
      )
    )
    const fiber = this.#options.forkEffect
      ? this.#options.forkEffect("relay.schedules.occurrence", effect)
      : Effect.runFork(effect)
    this.#occurrenceFibers.add(fiber)
    fiber.addObserver(() => this.#occurrenceFibers.delete(fiber))
  }

  async #executeOccurrence(
    schedule: RelayScheduleProjection,
    scheduledAt: number,
    signal?: AbortSignal
  ) {
    const startedAt = Date.now()
    // A step that changes a target's power or runs a command there mustn't
    // come between another schedule's, so those schedules take turns at a
    // target. Backups line up in the Relay's queue on their own, so a
    // schedule of them alone keeps out only another run of itself: due with
    // another schedule, it still takes its backup rather than skip it.
    const reservedFor = takesOnlyBackups(schedule) ? `${schedule.id}:` : ""
    const targetStates = schedule.targets.map(
      (target): TargetExecutionState => {
        const activeKey = `${reservedFor}${target.kind}:${target.id}`
        const overlapping = this.#activeTargets.has(activeKey)
        if (!overlapping) this.#activeTargets.add(activeKey)
        return {
          activeKey: overlapping ? null : activeKey,
          attempts: [],
          powerIntent:
            target.kind === "relay" || target.kind === "volume"
              ? ""
              : this.#options.powerIntent(target.kind, target.id),
          error: null,
          failure: null,
          inFlight: null,
          missing: false,
          startedAt: Date.now(),
          target,
        }
      }
    )
    const sequenceAttempts: Array<ScheduleActionAttempt> = []
    let sequenceFailure: string | null = null
    const runId = scheduleStableId(
      schedule.id,
      scheduledAt,
      this.#options.relayId
    )
    // Progress is written whole and in order, so the last write is the
    // latest state of every target. A required write, which a command waits
    // for before it's sent, is tried again briefly; it answers whether it
    // landed.
    const progressPermit = Semaphore.makeUnsafe(1)
    const recordProgress = (required: boolean) =>
      Effect.runPromise(
        progressPermit
          .withPermit(
            Effect.suspend(() =>
              this.#options.state.recordProgress(
                scheduleRunSchema.parse({
                  finishedAt: Date.now(),
                  id: runId,
                  revision: schedule.revision,
                  scheduleId: schedule.id,
                  scheduledAt,
                  sequenceAttempts,
                  startedAt,
                  status: "running",
                  targetRuns: targetStates.map((state) =>
                    targetRun(schedule.id, scheduledAt, state)
                  ),
                })
              )
            )
          )
          .pipe(
            Effect.retry({
              schedule: Schedule.exponential("200 millis"),
              times: required ? progressWriteRetries : 0,
            }),
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.sync(() => {
                this.#options.reportError?.(
                  "Relay schedule progress write failed",
                  cause
                )
                return false
              })
            )
          )
      )
    const targetRuns = await ensuringPromise(
      async () => {
        await Effect.runPromise(
          Effect.forEach(
            targetStates,
            (state) =>
              state.activeKey === null
                ? Effect.void
                : Effect.result(
                    promiseEffect(() => this.#targetExists(state.target))
                  ).pipe(
                    Effect.map((exists) => {
                      if (Result.isFailure(exists)) {
                        state.failure = errorMessage(exists.failure)
                        state.error = state.failure
                      } else if (!exists.success) {
                        state.missing = true
                        state.error = "Target no longer exists"
                      }
                    })
                  ),
            { concurrency: targetExecutionConcurrency }
          ),
          signal ? { signal } : undefined
        )

        // A backup serves this occurrence if it started since then: since it
        // was due, or since its last step that wasn't a backup, so one from
        // before the step that stopped a server isn't taken for one after.
        let dueAt = scheduledAt
        // Actions execute as ordered phases. A wait pauses the sequence once;
        // target work is still bounded by the normal concurrency limit.
        for (const action of schedule.actions) {
          if (action.type === "wait") {
            const actionStartedAt = Date.now()
            const canContinue = targetStates.some(
              (state) =>
                state.activeKey !== null &&
                (schedule.continueOnFailure || !state.failure) &&
                !state.missing
            )
            if (sequenceFailure || !canContinue) {
              sequenceAttempts.push(
                sequenceAttempt({
                  action,
                  error: sequenceFailure
                    ? "A previous sequence action failed"
                    : "No targets can continue",
                  scheduledAt,
                  scheduleId: schedule.id,
                  startedAt: actionStartedAt,
                  status: "not_run",
                })
              )
              continue
            }
            const waitResult = await Effect.runPromise(
              Effect.result(
                promiseEffect(() =>
                  waitForDuration(
                    waitDurationMs(action.duration, action.unit),
                    signal
                  )
                )
              )
            )
            if (Result.isSuccess(waitResult)) {
              dueAt = Date.now()
              sequenceAttempts.push(
                sequenceAttempt({
                  action,
                  error: null,
                  scheduledAt,
                  scheduleId: schedule.id,
                  startedAt: actionStartedAt,
                  status: "succeeded",
                })
              )
            } else {
              sequenceFailure = errorMessage(waitResult.failure)
              sequenceAttempts.push(
                sequenceAttempt({
                  action,
                  error: sequenceFailure,
                  scheduledAt,
                  scheduleId: schedule.id,
                  startedAt: actionStartedAt,
                  status: "failed",
                })
              )
            }
            continue
          }

          // What a stopped backup step takes together is settled once, of
          // the targets the step still runs on in this occurrence: one
          // skipped, as after an earlier step of its failed, is backed up
          // by no other target's run either.
          const step: BackupStep = {
            dueAt,
            served: new Map(),
            together:
              action.type === "backup"
                ? stoppedTogether(
                    targetStates
                      .filter(
                        (state) =>
                          state.activeKey !== null &&
                          !state.missing &&
                          !(state.failure && !schedule.continueOnFailure)
                      )
                      .map((state) => state.target),
                    action
                  )
                : null,
          }
          await Effect.runPromise(
            Effect.forEach(
              targetStates,
              (state) =>
                promiseEffect(() =>
                  this.#executeTargetAction(
                    schedule,
                    action,
                    state,
                    scheduledAt,
                    sequenceFailure,
                    recordProgress,
                    step,
                    signal
                  )
                ),
              { concurrency: targetExecutionConcurrency }
            ),
            signal ? { signal } : undefined
          )
          if (action.type !== "backup") dueAt = Date.now()
        }
        return targetStates.map((state) =>
          targetRun(schedule.id, scheduledAt, state)
        )
      },
      () => {
        // Reservation spans waits so another occurrence cannot interleave with
        // an ordered Stop -> Wait -> Start sequence.
        for (const state of targetStates) {
          if (state.activeKey !== null) {
            this.#activeTargets.delete(state.activeKey)
          }
        }
      }
    )
    const sequenceFailed = sequenceAttempts.some(
      (entry) => entry.status === "failed" || entry.status === "interrupted"
    )
    const targetStatus = aggregateRunStatus(
      targetRuns.map((target) => target.status)
    )
    const run = scheduleRunSchema.parse({
      finishedAt: Date.now(),
      id: runId,
      revision: schedule.revision,
      scheduleId: schedule.id,
      scheduledAt,
      startedAt,
      sequenceAttempts,
      status: sequenceFailed
        ? targetStatus === "succeeded" || targetStatus === "partial"
          ? "partial"
          : "failed"
        : targetStatus,
      targetRuns,
    })
    // Keep only this executing occurrence alive while its completion is pending.
    // A storage outage must not discard the result or re-execute its actions.
    signal?.throwIfAborted()
    let reported = false
    await Effect.runPromise(
      this.#options.state.completeRun(run).pipe(
        Effect.tapError((cause) =>
          Effect.sync(() => {
            if (reported) return
            reported = true
            this.#options.reportError?.(
              "Relay schedule completion write failed",
              cause
            )
          })
        ),
        Effect.retry({
          schedule: Schedule.min([
            Schedule.exponential("1 second"),
            Schedule.spaced("1 minute"),
          ]),
        })
      ),
      signal ? { signal } : undefined
    )
  }

  async #executeTargetAction(
    schedule: RelayScheduleProjection,
    action: TargetScheduleAction,
    state: TargetExecutionState,
    scheduledAt: number,
    sequenceFailure: string | null,
    recordProgress: (required: boolean) => Promise<boolean>,
    step: BackupStep,
    signal?: AbortSignal
  ) {
    if (state.activeKey === null) return
    const actionStartedAt = Date.now()
    if (sequenceFailure) {
      state.attempts.push(
        attempt({
          action,
          error: "A previous sequence action failed",
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "not_run",
          target: state.target,
        })
      )
      return
    }
    if (state.failure && !schedule.continueOnFailure) {
      state.attempts.push(
        attempt({
          action,
          error: "A previous action failed",
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "not_run",
          target: state.target,
        })
      )
      return
    }
    if (state.missing) {
      state.attempts.push(
        attempt({
          action,
          error: "Target no longer exists",
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "skipped_missing",
          target: state.target,
        })
      )
      return
    }
    if (this.#options.isPaused()) {
      state.attempts.push(
        attempt({
          action,
          error: "Not run: the Relay is paused",
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "not_run",
          target: state.target,
        })
      )
      return
    }
    if (!scheduleActionSupportsTarget(action, state.target)) {
      state.attempts.push(
        attempt({
          action,
          error: null,
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "skipped_unsupported",
          target: state.target,
        })
      )
      return
    }
    if (
      !scheduleActionAppliesToTarget(action, state.target) ||
      notAdmitted(action, state.target)
    ) {
      state.attempts.push(
        attempt({
          action,
          error: null,
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "skipped_policy",
          target: state.target,
        })
      )
      return
    }
    // Hearth refuses a scheduled backup where it would refuse a manual
    // one, as when backups are off for the target, its destination is
    // disabled, or it's being deleted, and says so in the schedule it sends.
    const refusal =
      action.type === "backup" ? backupRefusal(action, state.target) : null
    if (refusal) {
      state.attempts.push(
        attempt({
          action,
          error: `Not run: ${refusal}`,
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "not_run",
          target: state.target,
        })
      )
      return
    }
    // An App is backed up by its volumes. One that uses none has nothing
    // to back up, and its step says so rather than pass for a backup made.
    if (
      action.type === "backup" &&
      state.target.kind === "app" &&
      appBackupGroup(action, state.target).executions.length === 0
    ) {
      state.attempts.push(
        attempt({
          action,
          error: "Nothing to back up: this App uses no volume",
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "skipped_unsupported",
          target: state.target,
        })
      )
      return
    }
    // A command may run from the moment it's sent, so it's recorded as
    // unknown first: a restart before it ends leaves it that way, and the
    // interrupted occurrence never runs again.
    const inContainer =
      action.type === "console_command" && state.target.kind !== "instance"
    if (inContainer) {
      state.inFlight = attempt({
        action,
        error:
          "The Relay stopped before this command finished, so it may have run",
        scheduledAt,
        scheduleId: schedule.id,
        startedAt: actionStartedAt,
        status: "unknown",
        target: state.target,
      })
      // Sent only once a restart would report it, so it can't run unseen.
      if (!(await recordProgress(true))) {
        state.inFlight = null
        const failure =
          "Not run: the Relay couldn't record the command before sending it"
        if (!state.failure) {
          state.failure = failure
          state.error = failure
        }
        state.attempts.push(
          attempt({
            action,
            error: failure,
            scheduledAt,
            scheduleId: schedule.id,
            startedAt: actionStartedAt,
            status: "failed",
            target: state.target,
          })
        )
        return
      }
    }
    const executed = await ensuringPromise(
      () =>
        Effect.runPromise(
          Effect.result(
            promiseEffect(() =>
              this.#executeAction(
                schedule,
                action,
                state.target,
                scheduledAt,
                state.powerIntent,
                step,
                signal
              )
            )
          )
        ),
      () => {
        state.inFlight = null
      }
    )
    // Someone changed the target's power while the schedule ran, so its
    // later power steps give way rather than undo that. Or the Relay was
    // paused while the step waited its turn, or the target is being
    // deleted, which refuses every change to it.
    if (
      Result.isFailure(executed) &&
      executed.failure instanceof LaneRejectedError &&
      (executed.failure.reason === "superseded" ||
        executed.failure.reason === "paused" ||
        executed.failure.reason === "refused")
    ) {
      state.attempts.push(
        attempt({
          action,
          error:
            executed.failure.reason === "paused"
              ? "Not run: the Relay is paused"
              : executed.failure.reason === "refused"
                ? `Not run: ${executed.failure.message}`
                : `Not run: ${powerOwner(state.target)} power was changed during the schedule`,
          scheduledAt,
          scheduleId: schedule.id,
          startedAt: actionStartedAt,
          status: "not_run",
          target: state.target,
        })
      )
      if (inContainer) await recordProgress(false)
      return
    }
    const result = Result.isSuccess(executed) ? executed.success : undefined
    const failure = Result.isFailure(executed)
      ? errorMessage(executed.failure)
      : result?.unknown
        ? result.unknown
        : result && result.exitCode !== 0
          ? `The command exited with code ${result.exitCode}`
          : null
    // The first failure stays the target's error when later actions continue.
    if (failure && !state.failure) {
      state.failure = failure
      state.error = failure
    }
    state.attempts.push({
      ...attempt({
        action,
        error: failure,
        scheduledAt,
        scheduleId: schedule.id,
        startedAt: actionStartedAt,
        status: result?.unknown ? "unknown" : failure ? "failed" : "succeeded",
        target: state.target,
      }),
      ...(result && {
        result: {
          exitCode: result.exitCode,
          output: result.output,
          truncated: result.truncated,
        },
      }),
    })
    // A restart later in the occurrence keeps how the command went.
    if (inContainer) await recordProgress(false)
  }

  async #targetExists(target: ScheduleTarget) {
    if (target.kind === "relay") return target.id === this.#options.relayId
    if (target.kind === "instance") {
      return (await this.#options.findInstance(target.id)) !== null
    }
    if (target.kind === "app") {
      return (await this.#options.listAppIds()).has(target.id)
    }
    if (target.kind === "volume") {
      return (await this.#options.findVolume(target.id)) !== null
    }
    return (await this.#options.listDatabaseIds()).has(target.id)
  }

  async #executeAction(
    schedule: RelayScheduleProjection,
    action: TargetScheduleAction,
    target: ScheduleTarget,
    scheduledAt: number,
    powerIntent: string,
    step: BackupStep,
    signal?: AbortSignal
  ): Promise<ContainerCommandResult | undefined> {
    if (action.type === "console_command") {
      if (target.kind === "instance") {
        await this.#options.sendConsoleCommand(target.id, action.command)
        return
      }
      if (target.kind === "database") {
        return this.#options.runContainerCommand(
          { id: target.id, kind: "database" },
          action.command
        )
      }
      if (target.kind === "app") {
        const service = action.services?.[scheduleTargetKey(target)]
        if (!service) {
          throw new Error("No service was chosen to run the command")
        }
        return this.#options.runContainerCommand(
          { id: target.id, kind: "app", service },
          action.command
        )
      }
    }
    if (
      action.type === "power" &&
      target.kind !== "relay" &&
      target.kind !== "volume"
    ) {
      await this.#options.runPower(
        target.kind,
        target.id,
        action.action,
        powerIntent
      )
      return
    }
    if (action.type === "backup") {
      if (
        target.kind === "app" ||
        target.kind === "volume" ||
        step.together?.databases.some(({ id }) => id === target.id)
      ) {
        await this.#backUpTogether(
          schedule,
          action,
          target,
          step,
          scheduledAt,
          signal
        )
        return
      }
      const member = { targetId: target.id, targetKind: target.kind }
      await this.#backUp(
        {
          own: () => true,
          step,
          stoppedBatch: null,
          take:
            backupExecution(action, target)?.destination?.kind === "s3"
              ? this.#fromHearth({
                  actionId: action.id,
                  dueAt: step.dueAt,
                  members: [member],
                  revision: schedule.revision,
                  scheduledAt,
                  scheduleId: schedule.id,
                })
              : this.#fromQueue(
                  [this.#targetBackup(schedule, action, target, scheduledAt)],
                  step.dueAt
                ),
        },
        signal
      )
    }
  }

  // The backup of a game server, a database or Kiln a step asks for, as
  // Hearth projected it.
  #targetBackup(
    schedule: RelayScheduleProjection,
    action: Extract<TargetScheduleAction, { type: "backup" }>,
    target: ScheduleTarget,
    scheduledAt: number
  ): ScheduledBackupInput {
    // An App is backed up as its volumes, and a volume with the Apps of
    // the step that use it (`#backUpTogether`).
    if (target.kind === "app" || target.kind === "volume") {
      throw new Error("Volumes are backed up together")
    }
    const execution = backupExecution(action, target)
    // Kiln's own is full, whatever the step's.
    const mode =
      target.kind === "relay" ? "full" : (execution?.mode ?? action.mode)
    const deployedDestination =
      execution?.destination ??
      (action.mode === "full" && action.destination.kind === "local"
        ? ({ kind: "local" } as const)
        : null)
    if (!deployedDestination) {
      throw new Error("Scheduled backup destination is not deployed")
    }
    const backupId = scheduledBackupId({
      actionId: action.id,
      scheduledAt,
      scheduleId: schedule.id,
      targetId: target.id,
      targetKind: target.kind,
    })
    const runId = scheduleStableId(
      schedule.id,
      scheduledAt,
      this.#options.relayId
    )
    const taskId = scheduledBackupTaskId(backupId)
    const artifactId = scheduledBackupArtifactId(backupId)
    const targetKind = target.kind === "relay" ? "platform" : target.kind
    const artifactKind =
      mode === "incremental"
        ? ("restic_snapshot" as const)
        : targetKind === "instance"
          ? ("archive" as const)
          : targetKind === "database"
            ? ("database_dump" as const)
            : ("platform_bundle" as const)
    const destination = scheduledBackupDestination(
      deployedDestination,
      artifactId
    )
    return {
      artifactKind,
      backupId,
      catalog: {
        name: resolveScheduleBackupName(action.name, {
          backupId,
          instanceId: target.kind === "instance" ? target.id : "",
          runId,
          scheduleId: schedule.id,
          scheduleName: schedule.name,
          timestamp: scheduledAt,
        }),
        ...(mode === "incremental" && execution?.repositoryId
          ? { repositoryId: execution.repositoryId }
          : {}),
        scheduleId: schedule.id,
        storageId:
          action.destination.kind === "storage"
            ? action.destination.storageId
            : null,
      },
      destination,
      exclude: [],
      kind: "create",
      maxBytes: execution?.maxBytes ?? null,
      mode,
      reason: "scheduled",
      target: {
        id:
          targetKind === "platform"
            ? this.#options.platformTargetId()
            : target.id,
        kind: targetKind,
      },
      taskId,
    }
  }

  /**
   * Backs up an App as Hearth projected it. An App is a group of what it
   * keeps: backing it up backs up each volume it uses, each a backup of
   * its own, started together. Apps of the step that share a volume are
   * backed up together, as one batch, so the volume is backed up once;
   * each of them asks for the same batch and waits for it. Stopped, the
   * batch shares one stopped window, so each App stops once and its
   * volumes agree.
   *
   * The volumes are those Hearth last sent, which it sends again whenever
   * the App is deployed. A run that falls between the two takes those all
   * the same: a volume the App has taken up since waits for the next run,
   * and one that is gone fails alone, the rest still backed up.
   *
   * A volume the step names as a target is backed up the same way: with
   * the step's Apps that use it, as their batch, or alone when none does.
   *
   * A stopped step that backs up a database beside Apps or volumes takes
   * them all together (`stoppedTogether`): one batch of every volume and
   * database of the step on this Relay, so the databases are dumped while
   * the Apps are stopped. Each target of it, App, volume or database, asks
   * for the same batch and waits for its own.
   */
  async #backUpTogether(
    schedule: RelayScheduleProjection,
    action: Extract<TargetScheduleAction, { type: "backup" }>,
    target: ScheduleTarget,
    step: BackupStep,
    scheduledAt: number,
    signal?: AbortSignal
  ) {
    const { together } = step
    const whole =
      together &&
      (target.kind === "app"
        ? together.apps.includes(target.id)
        : target.kind === "volume"
          ? together.volumes.some(({ targetId }) => targetId === target.id)
          : true)
        ? together
        : null
    const { apps, executions, volumeTargets } = whole
      ? {
          apps: whole.apps,
          executions: whole.volumes,
          volumeTargets: whole.volumeTargets,
        }
      : target.kind === "volume"
        ? volumeBackupGroup(action, target)
        : { ...appBackupGroup(action, target), volumeTargets: [] }
    const databases = whole?.databases ?? []
    // An App that uses no volume was sent nothing to back up, and its step
    // was skipped before it got here.
    if (executions.length === 0) {
      if (target.kind === "volume") {
        throw new Error("Scheduled backup destination is not deployed")
      }
      return
    }
    if (executions.some((execution) => !execution.destination)) {
      throw new Error("Scheduled backup destination is not deployed")
    }
    const members = executions.length + databases.length
    if (
      members > SCHEDULED_APP_BACKUP_GROUP_MAX ||
      apps.length > SCHEDULED_APP_BACKUP_GROUP_MAX
    ) {
      throw new Error(
        whole
          ? "This stopped step backs up more together than one backup run takes; split it across steps"
          : "These Apps share volumes with more others than one backup run takes"
      )
    }
    const runId = scheduleStableId(
      schedule.id,
      scheduledAt,
      this.#options.relayId
    )
    // An App alone keeps the batch it always had; Apps together are one,
    // and a volume none of them uses is one of its own.
    const batchId = scheduleDeterministicUuid(
      "schedule-backup-batch",
      schedule.id,
      scheduledAt,
      [...(whole ? ["stopped"] : []), ...apps, ...volumeTargets].join(","),
      action.id
    )
    // Each target answers for its own: one of another's that fails, as of
    // a volume that is gone, fails that target's step and not this one's.
    const own = (index: number) => {
      const execution = executions[index]
      if (!execution)
        return databases[index - executions.length]!.id === target.id
      return target.kind === "volume"
        ? execution.targetId === target.id
        : target.kind === "app" && execution.appIds?.includes(target.id)
    }
    const stopped = action.consistency === "stopped"
    const stoppedBatch = stopped && members >= 2 ? batchId : null
    // Full backups to a bucket are Hearth's to take: it holds the bucket's
    // keys. Each target of a batch asks for all of it, and Hearth takes it
    // once, giving each the same IDs; each waits for its own to arrive.
    if (executions.some(({ destination }) => destination?.kind === "s3")) {
      const asked = [
        ...executions.map(({ targetId }) => ({
          targetId,
          targetKind: "volume" as const,
        })),
        ...databases.map(({ id }) => ({
          targetId: id,
          targetKind: "database" as const,
        })),
      ]
      await this.#backUp(
        {
          own,
          step,
          stoppedBatch,
          take: this.#fromHearth({
            actionId: action.id,
            dueAt: step.dueAt,
            members: asked,
            revision: schedule.revision,
            scheduledAt,
            scheduleId: schedule.id,
            together: true,
          }),
        },
        signal
      )
      return
    }
    const batch = stoppedBatch
      ? { batch: { id: stoppedBatch, size: members } }
      : {}
    const volumes = executions.map((execution): ScheduledBackupInput => {
      // The App a volume's backup is named for: the first of those that
      // use it, whichever App asks.
      const of = [...(execution.appIds ?? [])].sort()[0] ?? execution.targetId
      const backupId = scheduledBackupId({
        actionId: action.id,
        scheduledAt,
        scheduleId: schedule.id,
        targetId: execution.targetId,
        targetKind: execution.targetKind,
      })
      const incremental = execution.mode === "incremental"
      return {
        artifactKind: incremental ? "restic_snapshot" : "tar_archive",
        backupId,
        catalog: {
          batchId,
          ...(incremental && execution.repositoryId
            ? { repositoryId: execution.repositoryId }
            : {}),
          name: resolveScheduleBackupName(action.name, {
            backupId,
            instanceId: of,
            runId,
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            timestamp: scheduledAt,
          }),
          scheduleId: schedule.id,
          storageId:
            action.destination.kind === "storage"
              ? action.destination.storageId
              : null,
        },
        // Stopped, they share one stopped window; live, each runs alone.
        ...(stopped ? { consistency: "stopped" as const } : {}),
        ...batch,
        destination: scheduledBackupDestination(
          execution.destination!,
          scheduledBackupArtifactId(backupId)
        ),
        exclude: [],
        kind: "create",
        maxBytes: execution.maxBytes ?? null,
        mode: execution.mode,
        reason: "scheduled",
        target: { id: execution.targetId, kind: "volume" },
        taskId: scheduledBackupTaskId(backupId),
      }
    })
    // A database of the batch is dumped within its stopped window.
    const dumps = databases.map((database): ScheduledBackupInput => {
      const input = this.#targetBackup(schedule, action, database, scheduledAt)
      return {
        ...input,
        ...batch,
        catalog: { ...input.catalog!, batchId },
        consistency: "stopped",
      }
    })
    // Every member is queued before any is waited for, as a stopped
    // window starts only once its whole batch has arrived. Each target of
    // a batch queues the same tasks, by the same IDs: the first makes
    // them, and the others, now or after a restart, find them there.
    await this.#backUp(
      {
        own,
        step,
        stoppedBatch,
        take: this.#fromQueue([...volumes, ...dumps], step.dueAt),
      },
      signal
    )
  }

  // This Relay's own to make: queued, or the same ones already waiting or
  // taken since the step was due.
  #fromQueue(
    inputs: ReadonlyArray<ScheduledBackupInput>,
    dueAt: number
  ): TakeBackups {
    return async () =>
      (await this.#options.takeBackups(inputs, dueAt)).map((task, index) => ({
        shared: task.taskId !== inputs[index]?.taskId,
        task,
        taskId: task.taskId,
      }))
  }

  // Full ones to a bucket, which Hearth makes, so it is Hearth that says
  // which one the step shares. Whether that one will do is still this
  // Relay's to check, against its own journal, once it is here.
  #fromHearth(request: ScheduledBucketBackupRequest): TakeBackups {
    return async (shareNone) => {
      const taken = await this.#takeBucketBackups(
        shareNone ? { ...request, shareNone } : request
      )
      return request.members.map((member) => takenFor(taken, member))
    }
  }

  /**
   * Takes a step's backups, each its own or one it shares, and waits for
   * those `own` picks out. When one it shares won't do, it takes them again.
   *
   * A stopped batch's agree only with each other, so one batch serves every
   * target of the step: it is chosen once, and one it shares only when all
   * of it has ended without any being cancelled. Each target is then told how
   * its own ended, rather than wait for it a second time.
   */
  async #backUp(
    {
      own,
      step,
      stoppedBatch,
      take,
    }: {
      readonly own: (index: number) => boolean | undefined
      readonly step: BackupStep
      readonly stoppedBatch: string | null
      readonly take: TakeBackups
    },
    signal?: AbortSignal
  ) {
    const run = <A>(effect: Effect.Effect<A, unknown>) =>
      Effect.runPromise(effect, signal ? { signal } : undefined)
    const waitForOwn = (waits: ReadonlyArray<Effect.Effect<void, unknown>>) =>
      Effect.all(
        waits.filter((_, index) => own(index)),
        { concurrency: "unbounded", discard: true }
      )
    let asked = false
    const taking = Effect.suspend(() => {
      const shareNone = asked
      asked = true
      return promiseEffect(() => take(shareNone))
    }).pipe(
      Effect.map((taken) =>
        taken.map((backup) => ({
          shared: backup.shared,
          wait: this.#waitForTaken(backup, step.dueAt),
        }))
      )
    )
    const untilFit = Effect.retry({ while: isUnfit })
    if (!stoppedBatch) {
      return run(
        taking.pipe(
          Effect.flatMap((taken) => waitForOwn(taken.map(({ wait }) => wait))),
          untilFit
        )
      )
    }
    let served = step.served.get(stoppedBatch)
    if (!served) {
      served = run(
        taking.pipe(
          Effect.flatMap((taken) =>
            Effect.forEach(
              taken,
              ({
                shared,
                wait,
              }): Effect.Effect<Effect.Effect<void, unknown>, unknown> =>
                shared
                  ? Effect.matchEffect(wait, {
                      // One that failed is an answer, for the target it's of.
                      onFailure: (cause) =>
                        isUnfit(cause)
                          ? Effect.fail(cause)
                          : Effect.succeed(Effect.fail(cause)),
                      onSuccess: () => Effect.succeed(Effect.void),
                    })
                  : Effect.succeed(wait),
              { concurrency: "unbounded" }
            )
          ),
          untilFit
        )
      )
      step.served.set(stoppedBatch, served)
    }
    await run(waitForOwn(await served))
  }

  // Waits for one a step was given. One it shares that was cancelled, had
  // started before the step was due or never came is unfit to stand for it.
  #waitForTaken({ shared, task, taskId }: TakenBackup, dueAt: number) {
    const arrival = task
      ? Effect.succeed(task)
      : this.#bucketBackupArrival(taskId)
    if (!shared) {
      return arrival.pipe(
        Effect.flatMap((arrived) => this.#waitForBackup(arrived, false))
      )
    }
    const unfit = new SharedBackupUnfitError({ taskId })
    return arrival.pipe(
      Effect.mapError(() => unfit),
      Effect.filterOrFail(
        ({ startedAt }) => startedAt === null || startedAt >= dueAt,
        () => unfit
      ),
      Effect.flatMap((arrived) => this.#waitForBackup(arrived, true))
    )
  }

  // A Relay that just started may be asking before Hearth has reconnected.
  #takeBucketBackups(request: ScheduledBucketBackupRequest) {
    return Effect.runPromise(
      promiseEffect(() => this.#options.takeBucketBackups(request)).pipe(
        Effect.retry({
          schedule: Schedule.spaced("5 seconds"),
          while: (cause) =>
            !(cause instanceof BucketBackupRefusedError) &&
            Date.now() - this.#bootAt < scheduledBucketBackupArrivalTimeoutMs,
        })
      )
    )
  }

  // A bucket backup Hearth took arrives as a manual one does, sent by
  // Hearth, so there is nothing to wait on until it has. One that hasn't
  // within a few minutes fails its step; Hearth still sends it when it can.
  #bucketBackupArrival(taskId: string) {
    const getBackup = this.#options.getBackup
    return Effect.gen(function* () {
      for (;;) {
        const task = yield* Effect.tryPromise({
          try: () => getBackup(taskId),
          catch: (cause) =>
            new ScheduledBackupWaitError({
              cause,
              message: "Could not inspect the scheduled backup",
              taskId,
            }),
        })
        if (task) return task
        yield* Effect.sleep(`${scheduledBackupPollIntervalMs} millis`)
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: `${scheduledBucketBackupArrivalTimeoutMs} millis`,
        orElse: () =>
          Effect.fail(
            new ScheduledBackupWaitError({
              message: "Hearth took the backup but hasn't sent it yet",
              taskId,
            })
          ),
      })
    )
  }

  // `shared` is one something else asked for (`#backUp`).
  #waitForBackup(initial: RelayBackupTask, shared: boolean) {
    const getBackup = this.#options.getBackup
    const poll = Effect.gen(function* () {
      let task: RelayBackupTask | null = initial
      while (task.status === "queued" || task.status === "running") {
        yield* Effect.sleep(`${scheduledBackupPollIntervalMs} millis`)
        task = yield* Effect.tryPromise({
          try: () => getBackup(initial.taskId),
          catch: (cause) =>
            new ScheduledBackupWaitError({
              cause,
              message: "Could not inspect the scheduled backup",
              taskId: initial.taskId,
            }),
        })
        if (!task) {
          return yield* new ScheduledBackupWaitError({
            message: "Scheduled backup disappeared from the queue",
            taskId: initial.taskId,
          })
        }
      }
      if (
        shared &&
        task.status === "cancelled" &&
        // One that ran out of time would again.
        task.errorCode !== "timed_out"
      ) {
        return yield* new SharedBackupUnfitError({ taskId: initial.taskId })
      }
      if (task.status !== "succeeded") {
        return yield* new ScheduledBackupWaitError({
          message: task.error ?? `Scheduled backup ${task.status}`,
          taskId: initial.taskId,
        })
      }
    })
    return poll.pipe(
      Effect.timeoutOrElse({
        duration: `${scheduledBackupWaitTimeoutMs} millis`,
        orElse: () =>
          Effect.fail(
            new ScheduledBackupWaitError({
              message: "Scheduled backup timed out",
              taskId: initial.taskId,
            })
          ),
      })
    )
  }

  #serialized<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    return Effect.runPromise(
      this.#semaphore.withPermit(promiseEffect(operation))
    )
  }
}

function waitDurationMs(
  duration: number,
  unit: Extract<RelayScheduleAction, { type: "wait" }>["unit"]
) {
  const multiplier =
    unit === "milliseconds"
      ? 1
      : unit === "seconds"
        ? 1_000
        : unit === "minutes"
          ? 60_000
          : unit === "hours"
            ? 3_600_000
            : 86_400_000
  return duration * multiplier
}

async function waitForDuration(durationMs: number, signal?: AbortSignal) {
  let remainingMs = durationMs
  while (remainingMs > 0) {
    const chunkMs = Math.min(remainingMs, maximumTimerDurationMs)
    await Effect.runPromise(
      Effect.sleep(`${chunkMs} millis`),
      signal ? { signal } : undefined
    )
    remainingMs -= chunkMs
  }
}

function attempt(input: {
  action: Pick<RelayScheduleAction, "id" | "type">
  error: string | null
  scheduledAt: number
  scheduleId: string
  startedAt: number
  status:
    | "failed"
    | "not_run"
    | "skipped_missing"
    | "skipped_policy"
    | "skipped_unsupported"
    | "succeeded"
    | "unknown"
  target: ScheduleTarget
}): ScheduleActionAttempt {
  return {
    actionId: input.action.id,
    actionType: input.action.type as ScheduleActionType,
    error: input.error,
    finishedAt: Date.now(),
    id: scheduleStableId(
      input.scheduleId,
      input.scheduledAt,
      input.target.kind,
      input.target.id,
      input.action.id
    ),
    startedAt: input.startedAt,
    status: input.status,
  }
}

function sequenceAttempt(input: {
  action: Pick<RelayScheduleAction, "id" | "type">
  error: string | null
  scheduledAt: number
  scheduleId: string
  startedAt: number
  status:
    | "failed"
    | "not_run"
    | "skipped_missing"
    | "skipped_policy"
    | "skipped_unsupported"
    | "succeeded"
}): ScheduleActionAttempt {
  return {
    actionId: input.action.id,
    actionType: input.action.type,
    error: input.error,
    finishedAt: Date.now(),
    id: scheduleStableId(
      input.scheduleId,
      input.scheduledAt,
      "sequence",
      input.action.id
    ),
    startedAt: input.startedAt,
    status: input.status,
  }
}

function takesOnlyBackups(schedule: RelayScheduleProjection) {
  return schedule.actions.every(
    ({ type }) => type === "backup" || type === "wait"
  )
}

function targetRun(
  scheduleId: string,
  scheduledAt: number,
  state: TargetExecutionState
): ScheduleRun["targetRuns"][number] {
  const succeeded = state.attempts.some((entry) => entry.status === "succeeded")
  return {
    attempts: state.inFlight
      ? [...state.attempts, state.inFlight]
      : state.attempts,
    error: state.error,
    finishedAt: Date.now(),
    id: scheduleStableId(
      scheduleId,
      scheduledAt,
      state.target.kind,
      state.target.id
    ),
    startedAt: state.startedAt,
    status:
      state.activeKey === null
        ? "skipped_overlap"
        : state.inFlight
          ? "interrupted"
          : state.failure || state.missing
            ? "failed"
            : succeeded
              ? "succeeded"
              : "noop",
    target: state.target,
  }
}

function aggregateRunStatus(
  statuses: ReadonlyArray<
    "failed" | "interrupted" | "noop" | "skipped_overlap" | "succeeded"
  >
) {
  const failed = statuses.filter(
    (status) => status === "failed" || status === "interrupted"
  ).length
  if (failed === statuses.length && statuses.length > 0)
    return "failed" as const
  if (failed > 0) return "partial" as const
  if (statuses.some((status) => status === "succeeded")) {
    return "succeeded" as const
  }
  return "noop" as const
}

function readScheduleState(path: string) {
  return Effect.runPromise(
    promiseEffect(() => readFile(path, "utf8")).pipe(
      Effect.flatMap((contents) =>
        Effect.try({
          try: () => legacyScheduleStateSchema.parse(JSON.parse(contents)),
          catch: (cause) => cause,
        })
      ),
      Effect.catch((cause) =>
        hasErrorCode(cause, "ENOENT")
          ? Effect.succeed(null)
          : Effect.fail(cause)
      )
    )
  )
}

function hasErrorCode(cause: unknown, code: string) {
  return cause instanceof Error && "code" in cause && cause.code === code
}

function powerOwner(target: ScheduleTarget) {
  return target.kind === "database"
    ? "the database's"
    : target.kind === "app"
      ? "the App's"
      : "the server's"
}

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : "Unknown schedule error"
}

// Whether an incremental step reaches a target Hearth never admitted to it, as
// in a schedule kept from when one backed up game servers alone, until Hearth
// sends it again.
function notAdmitted(
  action: TargetScheduleAction,
  target: ScheduleTarget
): boolean {
  return (
    action.type === "backup" &&
    action.mode === "incremental" &&
    (target.kind === "database" || target.kind === "relay") &&
    !backupExecution(action, target)
  )
}

// What Hearth admitted of a backup step for one target.
function backupExecution(
  action: Extract<TargetScheduleAction, { type: "backup" }>,
  target: ScheduleTarget
) {
  return action.executions.find(
    (candidate) =>
      candidate.targetId === target.id && candidate.targetKind === target.kind
  )
}

/**
 * What a stopped step takes together on this Relay when it backs up a
 * database beside Apps or volumes: every volume its Apps use, each volume
 * it names, and those databases, as one batch, so each database is dumped
 * while the Apps are stopped. That is what choosing Stopped for an App and
 * its database means. It is of the
 * targets the step runs on in this occurrence, and only what Hearth
 * admitted: an App or a database refused runs or doesn't as it would alone,
 * so a database is dumped while the Apps that are backed up are stopped,
 * not one that was left out. Every App of it is stopped for as long as the
 * whole batch takes. Null when there is no database, or no volume, for it
 * to be: then each App is backed up as it always was.
 */
interface StoppedTogether {
  readonly apps: ReadonlyArray<string>
  readonly databases: ReadonlyArray<ScheduleTarget>
  /** The volumes it names that none of its Apps uses. */
  readonly volumeTargets: ReadonlyArray<string>
  readonly volumes: ReturnType<typeof appBackupGroup>["executions"]
}

function stoppedTogether(
  running: ReadonlyArray<ScheduleTarget>,
  action: Extract<TargetScheduleAction, { type: "backup" }>
): StoppedTogether | null {
  if (action.consistency !== "stopped") return null
  const targets = running.filter(
    (target) =>
      scheduleActionAppliesToTarget(action, target) &&
      backupRefusal(action, target) === null
  )
  const databases = targets.filter(
    (target) =>
      target.kind === "database" && backupExecution(action, target)?.destination
  )
  if (databases.length === 0) return null
  const apps = targets
    .filter((target) => target.kind === "app")
    .map((target) => target.id)
    .sort()
  const named = new Set(
    targets.flatMap((target) => (target.kind === "volume" ? [target.id] : []))
  )
  // The volumes those Apps use, and no other App's, and those it names.
  const used = (execution: (typeof action.executions)[number]) =>
    execution.appIds?.some((appId) => apps.includes(appId)) ?? false
  const volumes = action.executions.filter(
    (execution) =>
      execution.targetKind === "volume" &&
      (used(execution) || named.has(execution.targetId))
  )
  if (volumes.length === 0) return null
  const volumeTargets = volumes
    .filter((execution) => !used(execution))
    .map(({ targetId }) => targetId)
    .sort()
  return { apps, databases, volumeTargets, volumes }
}

// What Hearth admitted of an App's backup: each volume's it
// uses, and those of the step's Apps it shares a volume with.
function appBackupGroup(
  action: Extract<TargetScheduleAction, { type: "backup" }>,
  target: ScheduleTarget
) {
  return scheduledAppBackupGroup(action.executions, target.id)
}

/**
 * What a volume the step names is backed up with: the batch of the step's
 * Apps that use it, as Hearth sent it, or the volume alone when none does.
 */
function volumeBackupGroup(
  action: Extract<TargetScheduleAction, { type: "backup" }>,
  target: ScheduleTarget
) {
  const execution = backupExecution(action, target)
  const [appId] = execution?.appIds ?? []
  if (appId !== undefined) {
    return {
      ...scheduledAppBackupGroup(action.executions, appId),
      volumeTargets: [] as Array<string>,
    }
  }
  return {
    apps: [] as Array<string>,
    executions: execution ? [execution] : [],
    volumeTargets: [target.id],
  }
}

// Why Hearth refused a backup step for a target, as it would a manual one.
// An App's is refused whole when any of its backups is, and so is a
// volume's backed up with Apps.
function backupRefusal(
  action: Extract<TargetScheduleAction, { type: "backup" }>,
  target: ScheduleTarget
): string | null {
  const executions =
    target.kind === "app"
      ? appBackupGroup(action, target).executions
      : target.kind === "volume"
        ? volumeBackupGroup(action, target).executions
        : [backupExecution(action, target)]
  return executions.find((execution) => execution?.refusal)?.refusal ?? null
}

// Where a backup the Relay makes on its own goes, its disk or a restic
// repository, with the artifact's identity. A full backup to a bucket is
// Hearth's to take, never made here.
function scheduledBackupDestination(
  deployed: NonNullable<
    Extract<
      TargetScheduleAction,
      { type: "backup" }
    >["executions"][number]["destination"]
  >,
  artifactId: string
) {
  if (deployed.kind === "s3") {
    throw new Error("A bucket's full backups are Hearth's to take")
  }
  return { ...deployed, artifactId }
}

/** One backup Hearth took for a step, by the IDs Hearth gave it. */
export type TakenBucketBackup = Extract<
  ScheduledBucketBackupReply,
  { taken: true }
>["backups"][number]

// The backup Hearth gave of one thing the Relay asked for.
function takenFor(
  taken: ReadonlyArray<TakenBucketBackup>,
  member: { targetId: string; targetKind: string }
) {
  const backup = taken.find(
    ({ targetId, targetKind }) =>
      targetId === member.targetId && targetKind === member.targetKind
  )
  if (!backup) throw new Error("Hearth took the step but not this backup")
  return backup
}

/**
 * Asks every connected Hearth to take a step's bucket backups. The one
 * whose schedule it is takes them, and answers each one's IDs; its word
 * only lets the step wait, since each backup still arrives as a task that
 * Hearth is allowed to send.
 */
export async function askHearthForBucketBackups(
  requestClients: (
    operation: "schedule.backup.take",
    payload: ScheduledBucketBackupRequest,
    timeoutMs: number
  ) => Promise<ReadonlyArray<{ payload: unknown }>>,
  request: ScheduledBucketBackupRequest
): Promise<ReadonlyArray<TakenBucketBackup>> {
  const replies = (
    await requestClients("schedule.backup.take", request, 30_000)
  ).flatMap(({ payload }) => {
    const reply = scheduledBucketBackupReplySchema.safeParse(payload)
    return reply.success ? [reply.data] : []
  })
  const taken = replies.find((reply) => reply.taken)
  if (taken?.taken) return taken.backups
  const refused = replies.find((reply) => !reply.taken)
  if (refused && !refused.taken) {
    throw new BucketBackupRefusedError({ message: refused.reason })
  }
  throw new Error(
    "Hearth didn't answer in time to take this backup; it may still take it and send it here"
  )
}

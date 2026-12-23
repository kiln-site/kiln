import { randomUUID } from "node:crypto"
import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import {
  compareKilnReleaseVersions,
  DEFAULT_CONTAINER_LOG_LIMIT,
  DEFAULT_KILN_GIT_REPO,
  isKilnGitRepositorySource,
  isKilnNightlyVersion,
  isKilnReleaseVersion,
  kilnReleaseVersionCore,
  kilnImageRepository,
  relaySystemUpdateSchema,
  updateWaitingPhase,
  type RelaySystemUpdate,
} from "@workspace/contracts"
import { Clock, Effect, Metric, Schedule, Semaphore } from "effect"

import {
  currentContainerLogLimit,
  useContainerLogLimit,
} from "./container-logs.js"
import { runContainer } from "./docker-container-spec.js"
import { DockerEngine, isDockerNotFound } from "./docker-engine.js"
import { RelayNotFoundError, RelaySystemUpdateError } from "./effect/errors.js"
import { loadInstallationSettings } from "./installation-settings.js"
import { RELAY_EXECUTABLE } from "./relay-executable.js"
import type { RestartReservation, RestartWait } from "./restart-wait.js"
import {
  KILN_INSTALLATION_LABEL,
  kilnComponent,
  managedImageChannel,
  type KilnComponent,
} from "./update-container.js"

const STALE_UPDATE_MS = 10 * 60_000
const ORPHAN_LOCK_MS = 30_000
// How long the installer waits for a replacement before leaving it to run.
const REPLACEMENT_WAIT_MS = 20 * 60_000
// How often the Relay reads the records on disk again, for updates another
// process started: the installer's.
const RECORDS_REREAD_MS = 60_000

/**
 * Hearth and Relay updates this Relay ran, by how they ended. Each is
 * counted once, by whichever Relay process first finds it finished, which
 * marks it counted in its records; for a Relay's own update that's its
 * replacement, or the Relay put back when it was rolled back.
 */
const finishedUpdates = Metric.counter("relay.update.finished", {
  description: "Hearth and Relay updates the Relay ran that finished",
  attributes: { unit: "{update}" },
  incremental: true,
})

/** The channel the Relay's own container follows, as eligibility sees it. */
export type RelayUpdateChannel =
  | "latest"
  | "latest-nightly"
  // This distribution's image, pinned to a version or digest.
  | "pinned"
  // Not one Kiln updates: another registry, a local build, or another
  // installation's.
  | "external"
  // Not in a container Docker can inspect, as when run from source.
  | "unknown"

interface ContainerInspect {
  Config: {
    Env?: Array<string> | null
    Hostname?: string
    Image: string
    Labels: Record<string, string | undefined> | null
  }
  Id: string
  // Its image's ID.
  Image: string
  Mounts?: Array<{ Destination?: string }> | null
  Name: string
}

interface ImageInspect {
  Config?: {
    Labels?: Record<string, string | undefined> | null
  }
  Id?: string
}

interface HelperInspect {
  State?: {
    Running?: boolean
  }
}

export interface UpdateOperation {
  batchId?: string
  component: KilnComponent
  // Counted in `relay.update.finished` once it finishes, however long the
  // Relay is down meanwhile. Records from before the count don't have it,
  // and are never counted.
  countable?: boolean
  error: string | null
  phase?: string
  finishedAt: string | null
  id: string
  // Labels a replacement whose container predates installation IDs.
  installationId?: string
  previousImage: string
  // The image ID it ran before, kept after a successful update for a
  // downgrade (docker-cleanup.ts). Records from before don't have it.
  previousImageId?: string
  // The Relay image its helper ran, by digest. Records from before, and a
  // Relay's own replacement, which runs its target image, don't have it.
  helperImage?: string
  requestedImage: string
  // The Hearth request that started it, so a browser that lost the reply
  // can find it in the Relay's snapshot.
  requestId?: string
  // A failed update whose target was put back as it was. Records from
  // before don't say.
  rolledBack?: boolean
  startedAt: string
  status: "failed" | "running" | "succeeded"
  targetContainer: string
  targetReference?: string
  version: string
}

interface UpdateBatch {
  id: string
  operationIds: Array<string>
}

/** What Docker cleanup must know of updates; see `cleanupState`. */
export interface UpdateCleanupState {
  readonly finishedHelpers: ReadonlySet<string>
  readonly kept: ReadonlySet<string>
  readonly named: ReadonlySet<string>
  readonly targets: ReadonlySet<string>
  readonly updating: boolean
}

interface InstallationIdentity {
  readonly installationId?: string | null
  readonly installationIdConfigured?: boolean
  // The Relay's own container: whatever its labels say, it's this
  // installation's.
  readonly ownContainerId?: string | null
}

interface SystemUpdateTargetInput {
  targetContainer: string
  targetImage: string
  version: string
}

export class SystemUpdateManager {
  readonly #batchSemaphore = Semaphore.makeUnsafe(1)
  // Read on each use: Hearth can give the Relay its installation ID at any
  // time after it starts.
  readonly #installation: InstallationIdentity
  readonly #gitRepository: string
  readonly #operationsDirectory: string
  readonly #engine: DockerEngine
  #activeBatch: { id: string } | null = null
  // The latest update of each component. Records on disk are merged in on
  // the first read, and again each RECORDS_REREAD_MS.
  readonly #latest = new Map<KilnComponent, UpdateOperation>()
  #latestLoadedAt: number | null = null
  // Updates this process is still starting. Their helper isn't launched yet,
  // so `status` doesn't take its absence for a helper that stopped.
  readonly #starting = new Set<string>()
  readonly #ownContainer: Effect.Effect<string | null>
  #ownContainerId: string | null = null
  // Finished updates this process has counted, or found counted or not
  // countable.
  readonly #counted = new Set<string>()
  readonly #relayId: () => string

  // Why a container may not be updated now, such as a Hearth held stopped
  // for an offline restore; null when it may.
  readonly #refuseTarget: (container: string) => Effect.Effect<string | null>
  readonly #restartWait: RestartWait | null
  readonly #recordOperations: (
    write: Effect.Effect<void, RelaySystemUpdateError>
  ) => Effect.Effect<void, RelaySystemUpdateError>

  constructor(
    config: {
      dataDirectory: string
      dockerSocket?: string
      gitRepository?: string
      installationId?: string | null
      installationIdConfigured?: boolean
      // Read on each use, as pairing can change it.
      nodeId?: string
    },
    options: {
      refuseTarget?: (container: string) => Effect.Effect<string | null>
      /** The ID of the Relay's own container, or null when it can't tell. */
      ownContainer?: Effect.Effect<string | null>
      /**
       * Writes a batch's records where Docker cleanup can't be deciding
       * meanwhile, so it either sees them or is done before the pulls.
       */
      recordOperations?: (
        write: Effect.Effect<void, RelaySystemUpdateError>
      ) => Effect.Effect<void, RelaySystemUpdateError>
      /** Waits for what replacing the Relay would cut off. */
      restartWait?: RestartWait
    } = {}
  ) {
    this.#refuseTarget = options.refuseTarget ?? (() => Effect.succeed(null))
    this.#ownContainer = options.ownContainer ?? Effect.succeed(null)
    this.#recordOperations = options.recordOperations ?? ((write) => write)
    this.#restartWait = options.restartWait ?? null
    this.#engine = new DockerEngine(
      config.dockerSocket ?? "/var/run/docker.sock"
    )
    this.#gitRepository = config.gitRepository ?? DEFAULT_KILN_GIT_REPO
    this.#installation = config
    this.#operationsDirectory = join(config.dataDirectory, "updates")
    this.#relayId = () => config.nodeId ?? ""
  }

  // Found once: the Relay's container doesn't change while it runs. Asked
  // again while unknown, as a Docker hiccup mustn't hide it for good.
  #identity(): Effect.Effect<InstallationIdentity> {
    return Effect.suspend(() =>
      this.#ownContainerId
        ? Effect.succeed(this.#ownContainerId)
        : this.#ownContainer.pipe(
            Effect.tap((id) =>
              Effect.sync(() => {
                this.#ownContainerId = id
              })
            )
          )
    ).pipe(
      Effect.map((ownContainerId) => ({
        installationId: this.#installation.installationId,
        installationIdConfigured: this.#installation.installationIdConfigured,
        ownContainerId,
      }))
    )
  }

  /**
   * Inspects a container Hearth named, or this Relay's own when `container`
   * is null. Hearth asks every Relay for its own container and only the one
   * on its Docker host has it, so a named container that isn't here fails
   * with RelayNotFoundError rather than as a Relay error.
   */
  inspect(container: string | null) {
    return inspectContainerEffect(this.#engine, container ?? hostname()).pipe(
      Effect.catchIf(
        (cause) => container !== null && isContainerMissing(cause),
        () =>
          Effect.fail(
            RelayNotFoundError.make({
              message: `Container ${container} isn't on this Relay's Docker host`,
            })
          )
      ),
      Effect.flatMap((inspected) =>
        this.#identity().pipe(
          Effect.map((installation) =>
            updateEligibility(inspected, installation, this.#gitRepository)
          )
        )
      ),
      Effect.withSpan("relay.systemUpdates.inspect")
    )
  }

  /** The channel the Relay's own container follows, for its telemetry. */
  ownUpdateChannel(): Effect.Effect<RelayUpdateChannel> {
    // The container the Relay resolved for itself, which a custom hostname
    // doesn't hide; its hostname when it couldn't tell.
    return this.#identity().pipe(
      Effect.flatMap((installation) =>
        inspectContainerEffect(
          this.#engine,
          installation.ownContainerId ?? hostname()
        ).pipe(
          Effect.map((inspected) =>
            updateChannel(inspected, installation, this.#gitRepository)
          )
        )
      ),
      Effect.orElseSucceed((): RelayUpdateChannel => "unknown")
    )
  }

  start(
    input: {
      helperImage: string
      targetContainer: string
      targetImage: string
      version: string
    },
    signal?: AbortSignal
  ) {
    return this.startBatch(
      {
        helperImage: input.helperImage,
        targets: [input],
      },
      signal
    ).pipe(
      Effect.flatMap((operations) =>
        operations[0]
          ? Effect.succeed(operations[0])
          : systemUpdateFailure("start.batch", "No update target was queued")
      )
    )
  }

  startBatch(
    input: {
      helperImage: string
      requestId?: string
      targets: ReadonlyArray<SystemUpdateTargetInput>
      /** How long to wait for what replacing the Relay would cut off. */
      waitMs?: number
    },
    signal?: AbortSignal
  ) {
    const engine = this.#engine
    const identity = this.#identity()
    const gitRepository = this.#gitRepository
    const operationsDirectory = this.#operationsDirectory
    const setActiveBatch = (id: string) => {
      this.#activeBatch = { id }
    }
    const finishOnceReplaced = (reservation: RestartReservation) =>
      this.#finishOnceReplaced(reservation)
    const starting = this.#starting
    return this.#batchSemaphore.withPermit(
      Effect.gen({ self: this }, function* () {
        yield* ensureNotAbortedEffect(signal)
        if (
          releaseImageComponent(input.helperImage, gitRepository) !== "relay"
        ) {
          return yield* systemUpdateFailure(
            "start.validate",
            "The update helper must be a Relay digest from this distribution"
          )
        }
        if (input.targets.length === 0) {
          return yield* systemUpdateFailure(
            "start.validate",
            "Choose at least one update target"
          )
        }

        yield* systemUpdateOperation("start.createDirectory", () =>
          mkdir(operationsDirectory, { recursive: true, mode: 0o700 })
        )
        const activeBatch = yield* this.#runningBatchEffect()
        const batchId = activeBatch?.id ?? randomUUID()
        const startedAt = new Date().toISOString()
        const installation = yield* identity
        const preparedTargets = yield* Effect.forEach(
          input.targets,
          (targetInput) =>
            prepareUpdateEffect(
              engine,
              targetInput,
              batchId,
              startedAt,
              installation,
              gitRepository,
              input.requestId
            ),
          { concurrency: "unbounded" }
        )
        for (const target of preparedTargets) {
          const refusal = yield* this.#refuseTarget(
            target.operation.targetContainer
          )
          if (refusal) {
            return yield* systemUpdateFailure("start.validate", refusal)
          }
        }
        const prepared = preparedTargets.sort((left, right) =>
          left.operation.component === right.operation.component
            ? 0
            : left.operation.component === "hearth"
              ? -1
              : 1
        )
        // Each names the helper image it runs under, which may never become
        // the Relay's own, so cleanup knows it's this Relay's.
        const operations = prepared.map(({ operation }) => ({
          ...operation,
          helperImage: input.helperImage,
        }))

        yield* acquireOperationLocksEffect(operationsDirectory, operations)
        for (const { id } of operations) starting.add(id)
        // Whether they start only once a wait is over, after this answers.
        let waits = false
        // Whether the Relay is being replaced, which its reservation outlasts.
        let replacing = false
        const restartWait = operations.some(
          ({ component }) => component === "relay"
        )
          ? this.#restartWait
          : null
        let reservation: RestartReservation | null = null
        const failOperations = (cause: RelaySystemUpdateError) =>
          failQueuedOperationsEffect(
            operationsDirectory,
            operations,
            signal?.aborted
              ? "The update request was cancelled before replacement started."
              : cause.message
          )

        return yield* Effect.gen({ self: this }, function* () {
          // Again now the targets are locked: maintenance may have begun
          // since the check above, and it takes the same locks to hold Hearth.
          for (const operation of operations) {
            const refusal = yield* this.#refuseTarget(operation.targetContainer)
            if (refusal) {
              return yield* systemUpdateFailure("start.validate", refusal)
            }
          }
          // Recorded before the images are pulled, which can take minutes,
          // so a Relay restarted meanwhile, and Docker cleanup, know of them.
          yield* this.#recordOperations(
            Effect.forEach(
              operations,
              (operation) =>
                writeOperationEffect(operationsDirectory, operation),
              { discard: true }
            )
          )
          this.#remember(operations)
          const images = uniqueUpdateImages(input.helperImage, prepared)
          const inspectedImages = yield* Effect.forEach(
            images,
            ({ component, image }) =>
              pullAndVerifyImageEffect(
                engine,
                image,
                component,
                gitRepository,
                signal
              ).pipe(Effect.map((inspected) => ({ image, inspected }))),
            { concurrency: "unbounded" }
          )
          for (const { input: targetInput, operation } of prepared) {
            const inspected = inspectedImages.find(
              ({ image }) => image === targetInput.targetImage
            )?.inspected
            const imageVersion =
              inspected?.Config?.Labels?.["org.opencontainers.image.version"]
            if (
              !imageVersionMatchesRelease(imageVersion, targetInput.version)
            ) {
              return yield* systemUpdateFailure(
                "start.verifyImage",
                `The ${operation.component} image version does not match the release`
              )
            }
          }

          const volumesFrom =
            prepared.find(({ operation }) => operation.component === "relay")
              ?.container ?? (yield* inspectContainerEffect(engine, hostname()))
          const volumesFromLabels = volumesFrom.Config.Labels ?? {}
          if (
            kilnComponent(volumesFromLabels["io.kiln.component"]) !== "relay" ||
            !isKilnGitRepositorySource(
              volumesFromLabels["org.opencontainers.image.source"],
              gitRepository
            )
          ) {
            return yield* systemUpdateFailure(
              "start.verifyRelay",
              "Docker could not identify this Relay container"
            )
          }

          const launch = (
            joined: UpdateBatch | null,
            launchSignal?: AbortSignal
          ) =>
            Effect.gen(function* () {
              const batch: UpdateBatch = {
                id: batchId,
                operationIds: [
                  ...(joined?.operationIds ?? []),
                  ...operations.map(({ id }) => id),
                ],
              }
              yield* writeBatchEffect(operationsDirectory, batch)
              yield* ensureNotAbortedEffect(launchSignal)

              const helperState = joined
                ? yield* helperStateEffect(engine, batchId)
                : "stopped"
              // One that may still run takes up what joined its batch.
              if (helperState === "stopped") {
                yield* cleanupHelperEffect(engine, batchId)
                yield* launchBatchHelperEffect(
                  engine,
                  {
                    batchId,
                    helperImage: input.helperImage,
                    operationsDirectory,
                    volumesFrom: volumesFrom.Id,
                  },
                  launchSignal
                )
              }
              setActiveBatch(batchId)
              if (reservation) {
                replacing = true
                reservation.began()
                yield* finishOnceReplaced(reservation)
              }
            })
          const waitMs = input.waitMs ?? 0
          reservation = restartWait?.reserve() ?? null
          if (!reservation || !restartWait?.needed(waitMs)) {
            yield* launch(activeBatch, signal)
            return operations
          }
          // Everything it needs is here, so the wait is all that's left:
          // Hearth has its answer now, and reads the rest from the snapshot.
          const waiting = operations.map((operation) => ({
            ...operation,
            phase: updateWaitingPhase,
          }))
          yield* Effect.forEach(
            waiting,
            (operation) => writeOperationEffect(operationsDirectory, operation),
            { discard: true }
          )
          this.#remember(waiting)
          waits = true
          yield* reservation.wait("update", waitMs).pipe(
            Effect.andThen(
              Effect.forEach(
                operations,
                (operation) =>
                  writeOperationEffect(operationsDirectory, operation),
                { discard: true }
              )
            ),
            Effect.andThen(
              this.#batchSemaphore
                .withPermit(
                  this.#runningBatchEffect().pipe(
                    // Hearth's own update may have started meanwhile. Two
                    // helpers never run at once.
                    Effect.flatMap((running) =>
                      running && running.id !== batchId
                        ? Effect.succeed(false)
                        : launch(running).pipe(Effect.as(true))
                    )
                  )
                )
                .pipe(
                  Effect.repeat({
                    schedule: Schedule.spaced("2 seconds"),
                    until: (launched) => launched,
                  })
                )
            ),
            Effect.catch((cause) =>
              failOperations(cause).pipe(
                Effect.catch((failure) =>
                  Effect.logWarning(
                    "A failed update couldn't be recorded",
                    failure
                  )
                )
              )
            ),
            Effect.ensuring(
              Effect.sync(() => {
                for (const { id } of operations) starting.delete(id)
                if (!replacing) reservation?.finished()
              })
            ),
            Effect.forkDetach
          )
          return waiting
        }).pipe(
          Effect.catch((cause) =>
            failOperations(cause).pipe(
              Effect.andThen(
                Effect.sync(() =>
                  operations.map((operation): UpdateOperation => ({
                    ...operation,
                    error: signal?.aborted
                      ? "The update request was cancelled before replacement started."
                      : cause.message,
                    finishedAt: new Date().toISOString(),
                    status: "failed",
                  }))
                )
              ),
              Effect.tap((failed) => Effect.sync(() => this.#remember(failed))),
              Effect.flatMap((failed) =>
                signal?.aborted
                  ? systemUpdateFailure(
                      "start.cancelled",
                      abortReason(signal).message,
                      abortReason(signal)
                    )
                  : Effect.succeed(failed)
              )
            )
          ),
          Effect.onInterrupt(() =>
            failQueuedOperationsEffect(
              operationsDirectory,
              operations,
              "The update request was interrupted before replacement started."
            ).pipe(
              Effect.catch((cleanupCause) =>
                Effect.logWarning(
                  "System update interruption cleanup failed",
                  cleanupCause
                )
              )
            )
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (waits) return
              for (const { id } of operations) starting.delete(id)
              if (!replacing) reservation?.finished()
            })
          )
        )
      }).pipe(Effect.withSpan("relay.systemUpdates.startBatch"))
    )
  }

  /**
   * The latest update of each component, for the Relay's snapshot. The
   * update helper records a running update's progress and outcome on disk,
   * so those are read again; this also notices updates that stopped without
   * an outcome (see `status`). What can't be read now is reported as last
   * known, and read again next time.
   */
  updates(): Effect.Effect<Array<RelaySystemUpdate>> {
    return Effect.gen({ self: this }, function* () {
      const now = yield* Clock.currentTimeMillis
      let recorded: ReadonlyArray<UpdateOperation> = []
      if (
        this.#latestLoadedAt === null ||
        now - this.#latestLoadedAt >= RECORDS_REREAD_MS
      ) {
        recorded = yield* recordedOperationsEffect(
          this.#operationsDirectory
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              this.#latestLoadedAt = now
            })
          ),
          Effect.catch((cause) =>
            Effect.logWarning(
              "System update records could not be read",
              cause
            ).pipe(Effect.as([]))
          )
        )
        this.#remember(recorded)
      }
      const running = Array.from(this.#latest.values()).filter(
        (operation) => operation.status === "running"
      )
      const current = yield* Effect.forEach(
        running,
        (operation) =>
          this.status(operation.id).pipe(
            Effect.catch(() => Effect.succeed(null))
          ),
        { concurrency: "unbounded" }
      )
      const found = current.flatMap((operation) => operation ?? [])
      this.#remember(found)
      yield* this.#countFinished([...recorded, ...found])
      return Array.from(this.#latest.values()).flatMap(reportedUpdate)
    })
  }

  /**
   * Counts each finished update once. A marker beside its record, created
   * only if absent, says it was counted, so a Relay that restarts doesn't
   * count it again.
   */
  #countFinished(
    operations: ReadonlyArray<UpdateOperation>
  ): Effect.Effect<void> {
    return Effect.forEach(
      operations,
      (operation) => {
        if (operation.status === "running" || this.#counted.has(operation.id)) {
          return Effect.void
        }
        if (operation.countable !== true) {
          this.#counted.add(operation.id)
          return Effect.void
        }
        return markCountedEffect(this.#operationsDirectory, operation.id).pipe(
          Effect.flatMap((marked) => {
            this.#counted.add(operation.id)
            if (!marked) return Effect.void
            return Metric.update(
              Metric.withAttributes(finishedUpdates, {
                "relay.id": this.#relayId(),
                "kiln.update.component": operation.component,
                "kiln.update.outcome": updateOutcome(operation),
                "kiln.update.to_version": operation.version,
              }),
              1
            )
          }),
          // Counted on a later look instead.
          Effect.catch((cause) =>
            Effect.logWarning("A finished update couldn't be counted", cause)
          )
        )
      },
      { discard: true }
    )
  }

  /**
   * What Docker cleanup must know of updates, from their records on disk,
   * so it holds for one another process runs too (docker-cleanup.ts):
   *
   * - `updating`: one is starting or running, before its helper exists too.
   * - `named`: every image an update replaced, put in place, or ran its
   *   helper from, by ID or digest: the Hearth and Relay images that are
   *   this Relay's to remove.
   * - `kept`: a running update's images, and the image each component ran
   *   before its latest successful update, for a downgrade.
   * - `finishedHelpers`: the helper containers of updates that finished.
   * - `targets`: the containers finished updates replaced, whose set-aside
   *   copies are this Relay's to remove.
   */
  cleanupState(): Effect.Effect<UpdateCleanupState> {
    return Effect.all([
      recordedOperationsEffect(this.#operationsDirectory, { strict: true }),
      // Clears a finished batch this process started, as a check of its
      // helper finds it stopped.
      this.running(),
    ]).pipe(
      Effect.map(([operations, batchRunning]) => {
        const images = (operation: UpdateOperation) => [
          operation.requestedImage,
          ...(operation.previousImageId ? [operation.previousImageId] : []),
          ...(operation.helperImage ? [operation.helperImage] : []),
        ]
        const running = operations.filter(
          (operation) => operation.status === "running"
        )
        const latest = new Map<KilnComponent, UpdateOperation>()
        for (const operation of operations) {
          if (operation.status !== "succeeded") continue
          const known = latest.get(operation.component)
          if (!known || isNewer(operation, known)) {
            latest.set(operation.component, operation)
          }
        }
        const helpers = new Map<string, boolean>()
        for (const operation of operations) {
          const helper = `kiln-updater-${operation.batchId ?? operation.id}`
          helpers.set(
            helper,
            (helpers.get(helper) ?? true) && operation.status !== "running"
          )
        }
        return {
          finishedHelpers: new Set(
            [...helpers].flatMap(([helper, finished]) =>
              finished ? [helper] : []
            )
          ),
          kept: new Set([
            ...running.flatMap(images),
            ...[...latest.values()].flatMap(
              (operation) => operation.previousImageId ?? []
            ),
          ]),
          named: new Set(operations.flatMap(images)),
          targets: new Set(
            operations.flatMap((operation) =>
              operation.status === "running" ? [] : [operation.targetContainer]
            )
          ),
          updating:
            running.length > 0 || this.#starting.size > 0 || batchRunning,
        }
      }),
      // A record it can't read may be a running update's, or the one that
      // names the image to keep: cleanup leaves updates' work alone.
      Effect.catch((cause) =>
        Effect.logWarning(
          "Docker cleanup leaves update leftovers alone: an update record can't be read",
          cause
        ).pipe(
          Effect.as({
            finishedHelpers: new Set<string>(),
            kept: new Set<string>(),
            named: new Set<string>(),
            targets: new Set<string>(),
            updating: true,
          })
        )
      )
    )
  }

  #remember(operations: ReadonlyArray<UpdateOperation>) {
    for (const operation of operations) {
      // One that can't be reported can't be compared with later ones either.
      if (reportedUpdate(operation).length === 0) continue
      const known = this.#latest.get(operation.component)
      if (!known || known.id === operation.id || isNewer(operation, known)) {
        this.#latest.set(operation.component, operation)
      }
    }
  }

  // Whether an update this Relay started is still running, or about to.
  running() {
    return this.#runningBatchEffect().pipe(
      Effect.map((batch) => batch !== null || this.#starting.size > 0)
    )
  }

  // Keeps the Relay from beginning what its replacement would cut off, until
  // it's replaced or its update ends without.
  #finishOnceReplaced(reservation: RestartReservation) {
    return Effect.sleep("5 seconds").pipe(
      Effect.repeat({ while: () => this.#replacesRelay() }),
      Effect.ensuring(Effect.sync(() => reservation.finished())),
      Effect.forkDetach
    )
  }

  #replacesRelay(): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const batch = yield* this.#runningBatchEffect()
      const operations = yield* Effect.forEach(
        batch?.operationIds ?? [],
        (id) => readOperationEffect(this.#operationsDirectory, id)
      )
      return operations.some(
        (operation) =>
          operation?.component === "relay" && operation.status === "running"
      )
      // One it can't read may be.
    }).pipe(Effect.catch(() => Effect.succeed(true)))
  }

  #runningBatchEffect() {
    // Looked up each time it runs: a wait asks again until none does.
    return Effect.suspend(() => {
      const active = this.#activeBatch
      if (!active) return Effect.succeed<UpdateBatch | null>(null)
      return helperStateEffect(this.#engine, active.id).pipe(
        Effect.flatMap((state) =>
          // Unless Docker says it stopped, it may still replace something.
          state === "stopped"
            ? Effect.sync(() => {
                if (this.#activeBatch === active) this.#activeBatch = null
                return null
              })
            : readBatchEffect(this.#operationsDirectory, active.id)
        )
      )
    })
  }

  status(id: string) {
    const engine = this.#engine
    const operationsDirectory = this.#operationsDirectory
    const starting = this.#starting
    return Effect.gen(function* () {
      if (!operationIdPattern.test(id)) return null
      const operation = yield* readOperationEffect(operationsDirectory, id)
      if (!operation) return null
      // Its helper isn't launched yet, so a missing helper means nothing.
      if (starting.has(operation.id)) return operation

      const helperId = operation.batchId ?? operation.id
      // The Relay that had it wait is gone, and the wait with it.
      const waited = operation.phase === updateWaitingPhase
      if (
        operation.status === "running" &&
        (waited || operationIsStale(operation)) &&
        (yield* helperStateEffect(engine, helperId)) === "stopped"
      ) {
        const failed: UpdateOperation = {
          ...operation,
          error: waited
            ? "The Relay restarted while this update waited for its deployments. Update it again."
            : "The update helper stopped without reporting an outcome. Inspect its Docker logs before trying again.",
          finishedAt: new Date().toISOString(),
          status: "failed",
        }
        yield* writeOperationEffect(operationsDirectory, failed)
        yield* releaseTargetLockEffect(
          operationsDirectory,
          operation.targetContainer,
          operation.id
        )
        yield* cleanupHelperEffect(engine, helperId)
        return failed
      }

      if (operation.status !== "running") {
        yield* releaseTargetLockEffect(
          operationsDirectory,
          operation.targetContainer,
          operation.id
        )
        if (operation.batchId) {
          yield* cleanupCompletedBatchEffect(
            engine,
            operationsDirectory,
            operation.batchId
          )
        } else {
          yield* cleanupHelperEffect(engine, id)
        }
      }
      return operation
    }).pipe(Effect.withSpan("relay.systemUpdates.status"))
  }
}

const operationIdPattern = /^[0-9a-f-]{36}$/u
const operationFilePattern = /^[0-9a-f-]{36}\.json$/u

export type RelayReplacement =
  | { readonly operation: UpdateOperation; readonly status: "finished" }
  // Not replaced: the image is an older release than the Relay.
  | {
      readonly current: string
      readonly status: "newer"
      readonly version: string
    }

/**
 * Replaces the Relay container `targetContainer` with one from `image`,
 * keeping its settings and data, as Hearth's updates do, at the same
 * release too, so running the installer again starts the Relay afresh. The
 * installer runs this from the image it downloaded, in a one-off container
 * with the Relay's volumes. Hearth's checks on what it may ask a Relay to
 * run (a release digest from this distribution, for this installation, on a
 * channel tag) don't apply: whoever runs the installer chose the image. An
 * older release than the Relay's isn't put in, as its data may have moved
 * on. The update takes the Relay's lock and records, so the Relay reports
 * it and an update Hearth starts waits for it, and its helper runs on if
 * the installer stops. Waits for the outcome.
 */
export const replaceRelayEffect = Effect.fn("relay.systemUpdates.replaceRelay")(
  function* (
    engine: DockerEngine,
    input: {
      // Where the Relay's data is in this container; by default, where the
      // Relay keeps it, found from its own settings.
      readonly dataDirectory?: string
      readonly image: string
      readonly targetContainer: string
      readonly waitMs?: number
    }
  ) {
    const container = yield* inspectContainerEffect(
      engine,
      input.targetContainer
    )
    const name = container.Name.replace(/^\//u, "")
    if (
      kilnComponent(container.Config.Labels?.["io.kiln.component"]) !== "relay"
    ) {
      return yield* systemUpdateFailure(
        "replace.validate",
        `${name} isn't a Kiln Relay`
      )
    }
    const dataDirectory =
      input.dataDirectory ?? (yield* relayDataDirectoryEffect(container))
    const image = yield* systemUpdateEffect(
      "replace.inspectImage",
      engine.inspectImage<unknown>(input.image)
    )
    const labels = isImageInspect(image) ? (image.Config?.Labels ?? {}) : {}
    const version = labels["org.opencontainers.image.version"]?.trim() ?? ""
    // The image itself, as its tag can move: a rollback points the tag back
    // at the Relay's old image, and a retry must still put in this one.
    const imageId = isImageInspect(image) ? (image.Id ?? "") : ""
    if (
      labels["io.kiln.component"] !== "relay" ||
      !isKilnReleaseVersion(version) ||
      !imageId.startsWith("sha256:")
    ) {
      return yield* systemUpdateFailure(
        "replace.validate",
        `${input.image} isn't a Kiln Relay release`
      )
    }
    // The replacement uses it by name, as the Relay did its channel tag.
    if (input.image.includes("@")) {
      return yield* systemUpdateFailure(
        "replace.validate",
        "Give the Relay image by its tag"
      )
    }
    const current =
      container.Config.Labels?.["org.opencontainers.image.version"]?.trim() ||
      null
    if (
      current !== null &&
      isKilnReleaseVersion(current) &&
      isDefiniteReleaseDowngrade(version, current)
    ) {
      return { current, status: "newer", version } satisfies RelayReplacement
    }

    // This runs apart from the Relay, so it takes its setting from its data.
    useContainerLogLimit(
      loadInstallationSettings({ KILN_RELAY_DATA_DIR: dataDirectory })
        .environment.KILN_CONTAINER_LOG_LIMIT ?? DEFAULT_CONTAINER_LOG_LIMIT
    )
    const directory = join(dataDirectory, "updates")
    yield* systemUpdateOperation("replace.createDirectory", () =>
      mkdir(directory, { recursive: true, mode: 0o700 })
    )
    yield* failAbandonedLockHolderEffect(engine, directory, name)
    const batchId = randomUUID()
    const operation: UpdateOperation = {
      batchId,
      component: "relay",
      countable: true,
      error: null,
      finishedAt: null,
      id: randomUUID(),
      phase: "Preparing",
      previousImage: container.Config.Image,
      previousImageId: container.Image,
      requestedImage: imageId,
      startedAt: new Date().toISOString(),
      status: "running",
      targetContainer: name,
      targetReference: input.image,
      version,
    }
    yield* acquireOperationLocksEffect(directory, [operation])
    yield* Effect.gen(function* () {
      yield* writeOperationEffect(directory, operation)
      yield* writeBatchEffect(directory, {
        id: batchId,
        operationIds: [operation.id],
      })
      yield* launchBatchHelperEffect(engine, {
        batchId,
        helperImage: imageId,
        operationsDirectory: directory,
        volumesFrom: container.Id,
      })
    }).pipe(
      Effect.catch((cause) =>
        failQueuedOperationsEffect(directory, [operation], cause.message).pipe(
          Effect.andThen(Effect.fail(cause))
        )
      )
    )

    const outcome = yield* awaitReplacementEffect(
      engine,
      directory,
      operation,
      Date.now() + (input.waitMs ?? REPLACEMENT_WAIT_MS)
    )
    yield* releaseTargetLockEffect(directory, name, operation.id)
    // It records its outcome just before it stops, and is removed once it has.
    yield* helperStateEffect(engine, batchId).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        times: 60,
        while: (state) => state === "running",
      }),
      Effect.andThen(cleanupCompletedBatchEffect(engine, directory, batchId)),
      Effect.catch((cause) =>
        Effect.logWarning("System update helper cleanup failed", cause)
      )
    )
    return { operation: outcome, status: "finished" } satisfies RelayReplacement
  }
)

// The outcome the helper records. One that stopped without recording it
// failed, as `status` finds; one still running when time's up is left to
// run, holding the lock.
const awaitReplacementEffect = Effect.fnUntraced(function* (
  engine: DockerEngine,
  directory: string,
  operation: UpdateOperation,
  deadline: number
) {
  const batchId = operation.batchId ?? operation.id
  while (true) {
    yield* Effect.sleep("1 second")
    const recorded = yield* readOperationEffect(directory, operation.id)
    if (recorded && recorded.status !== "running") return recorded
    if ((yield* helperStateEffect(engine, batchId)) === "stopped") {
      // It records its outcome before it stops.
      const last = yield* readOperationEffect(directory, operation.id)
      if (last && last.status !== "running") return last
      const failed: UpdateOperation = {
        ...(last ?? operation),
        error:
          "The update helper stopped without reporting an outcome. Inspect its Docker logs before trying again.",
        finishedAt: new Date().toISOString(),
        status: "failed",
      }
      yield* writeOperationEffect(directory, failed)
      return failed
    }
    if (Date.now() > deadline) {
      return yield* systemUpdateFailure(
        "replace.wait",
        `The Relay's replacement is taking long; it carries on as kiln-updater-${batchId}`
      )
    }
  }
})

// An update that holds `container`'s lock but stopped long ago without an
// outcome, as when the installer was killed before launching its helper,
// failed, as `status` would find. A Relay that isn't paired never asks
// `status`, so nothing else would free its lock. Twice as long as `status`
// waits: the Relay may still be pulling for an update it's starting, and
// only it knows that.
const failAbandonedLockHolderEffect = Effect.fnUntraced(function* (
  engine: DockerEngine,
  directory: string,
  container: string
) {
  const holder = yield* systemUpdateOperation("replace.readLock", () =>
    readFile(targetLockPath(directory, container), "utf8")
  ).pipe(
    Effect.map((text) => text.trim()),
    Effect.catch(() => Effect.succeed(""))
  )
  if (!holder) return
  const operation = yield* readOperationEffect(directory, holder).pipe(
    Effect.catch(() => Effect.succeed(null))
  )
  const startedAt = Date.parse(operation?.startedAt ?? "")
  if (
    operation?.status !== "running" ||
    !Number.isFinite(startedAt) ||
    Date.now() - startedAt <= 2 * STALE_UPDATE_MS ||
    (yield* helperStateEffect(engine, operation.batchId ?? operation.id)) !==
      "stopped"
  ) {
    return
  }
  yield* writeOperationEffect(directory, {
    ...operation,
    error:
      "The update helper stopped without reporting an outcome. Inspect its Docker logs before trying again.",
    finishedAt: new Date().toISOString(),
    status: "failed",
  })
  yield* releaseTargetLockEffect(directory, container, operation.id)
})

// Where the Relay keeps its data, which has to be on a volume this
// container shares.
const relayDataDirectoryEffect = Effect.fnUntraced(function* (
  container: ContainerInspect
) {
  const configured = (container.Config.Env ?? [])
    .filter((entry) => entry.startsWith("KILN_RELAY_DATA_DIR="))
    .at(-1)
    ?.slice("KILN_RELAY_DATA_DIR=".length)
    .trim()
  const directory = (configured || "/data").replace(/\/+$/u, "") || "/"
  const mounted = (container.Mounts ?? []).some(({ Destination }) => {
    const destination = Destination?.replace(/\/+$/u, "") ?? ""
    return (
      destination !== "" &&
      (directory === destination || directory.startsWith(`${destination}/`))
    )
  })
  if (!mounted) {
    return yield* systemUpdateFailure(
      "replace.validate",
      `The Relay keeps its data in ${directory}, which isn't on a volume`
    )
  }
  return directory
})

const recordedOperationsEffect = Effect.fn("relay.systemUpdates.recorded")(
  function* (directory: string, options: { readonly strict?: boolean } = {}) {
    const names = yield* systemUpdateOperation("operations.list", () =>
      readdir(directory)
    ).pipe(
      Effect.catch((cause) =>
        systemErrorCode(cause) === "ENOENT"
          ? Effect.succeed<Array<string>>([])
          : Effect.fail(cause)
      )
    )
    const operations = yield* Effect.forEach(
      names.filter((name) => operationFilePattern.test(name)),
      (name) =>
        readOperationEffect(directory, name.slice(0, -".json".length)).pipe(
          // One unreadable record must not hide the others, unless the
          // caller must know of every one.
          Effect.catch((cause) =>
            options.strict ? Effect.fail(cause) : Effect.succeed(null)
          )
        ),
      { concurrency: 8 }
    )
    return operations.flatMap((operation) => operation ?? [])
  }
)

// Creates the marker that says an update was counted: true when this call
// created it, false when it was already there. `id` names a file, so only a
// record ID is one.
function markCountedEffect(
  directory: string,
  id: string
): Effect.Effect<boolean, RelaySystemUpdateError> {
  if (!operationIdPattern.test(id)) {
    return systemUpdateFailure(
      "operation.markCounted",
      "The update operation ID is invalid"
    )
  }
  return systemUpdateOperation("operation.markCounted", () =>
    writeFile(join(directory, `${id}.counted`), "", { flag: "wx", mode: 0o600 })
  ).pipe(
    Effect.as(true),
    Effect.catch((cause) =>
      systemErrorCode(cause) === "EEXIST"
        ? Effect.succeed(false)
        : Effect.fail(cause)
    )
  )
}

function updateOutcome(
  operation: UpdateOperation
): "succeeded" | "rolled_back" | "failed" {
  if (operation.status === "succeeded") return "succeeded"
  return operation.rolledBack ? "rolled_back" : "failed"
}

function isNewer(operation: UpdateOperation, than: UpdateOperation): boolean {
  return Date.parse(operation.startedAt) > Date.parse(than.startedAt)
}

// Hearth rejects a whole snapshot that breaks its contract, so a long error
// is clamped and a record that still doesn't fit isn't reported.
function reportedUpdate(operation: UpdateOperation): Array<RelaySystemUpdate> {
  const reported = relaySystemUpdateSchema.safeParse({
    component: operation.component,
    error: operation.error?.slice(0, 2_000) ?? null,
    finishedAt: operation.finishedAt,
    id: operation.id,
    ...(operation.phase ? { phase: operation.phase.slice(0, 100) } : {}),
    ...(operation.requestId ? { requestId: operation.requestId } : {}),
    startedAt: operation.startedAt,
    status: operation.status,
    version: operation.version,
  })
  return reported.success ? [reported.data] : []
}

interface PreparedUpdate {
  container: ContainerInspect
  input: SystemUpdateTargetInput
  operation: UpdateOperation
}

const prepareUpdateEffect = Effect.fn("relay.systemUpdates.prepare")(function* (
  engine: DockerEngine,
  input: SystemUpdateTargetInput,
  batchId: string,
  startedAt: string,
  installation: InstallationIdentity,
  gitRepository: string,
  requestId: string | undefined
) {
  const targetComponent = releaseImageComponent(
    input.targetImage,
    gitRepository
  )
  const container = yield* inspectContainerEffect(engine, input.targetContainer)
  const eligibility = updateEligibility(container, installation, gitRepository)
  if (targetComponent === null || eligibility.component !== targetComponent) {
    return yield* systemUpdateFailure(
      "start.validate",
      "The selected container is not a component of this distribution"
    )
  }
  if (!eligibility.eligible) {
    return yield* systemUpdateFailure(
      "start.validate",
      eligibility.reason ?? "This container cannot be updated"
    )
  }
  if (!isKilnReleaseVersion(input.version)) {
    return yield* systemUpdateFailure(
      "start.validate",
      "The requested Kiln release version is invalid"
    )
  }
  if (
    isKilnReleaseVersion(eligibility.currentVersion) &&
    isDefiniteReleaseDowngrade(input.version, eligibility.currentVersion)
  ) {
    return yield* systemUpdateFailure(
      "start.validate",
      `Refusing to downgrade ${eligibility.currentVersion} to ${input.version}`
    )
  }
  const targetReference = managedImageChannel(
    container.Config.Image,
    targetComponent,
    gitRepository
  )
  if (!targetReference) {
    return yield* systemUpdateFailure(
      "start.validate",
      "The target no longer uses a managed channel tag"
    )
  }

  return {
    container,
    input,
    operation: {
      batchId,
      component: targetComponent,
      countable: true,
      error: null,
      phase: "Preparing",
      finishedAt: null,
      id: randomUUID(),
      ...(installation.installationId
        ? { installationId: installation.installationId }
        : {}),
      previousImage: container.Config.Image,
      previousImageId: container.Image,
      requestedImage: input.targetImage,
      ...(requestId ? { requestId } : {}),
      startedAt,
      status: "running",
      targetContainer: container.Name.replace(/^\//u, ""),
      targetReference,
      version: input.version,
    },
  } satisfies PreparedUpdate
})

function uniqueUpdateImages(
  helperImage: string,
  prepared: ReadonlyArray<PreparedUpdate>
): Array<{ component: KilnComponent; image: string }> {
  const images = new Map<string, KilnComponent>([[helperImage, "relay"]])
  for (const { input, operation } of prepared) {
    images.set(input.targetImage, operation.component)
  }
  return Array.from(images, ([image, component]) => ({ component, image }))
}

function acquireOperationLocksEffect(
  directory: string,
  operations: ReadonlyArray<UpdateOperation>
): Effect.Effect<void, RelaySystemUpdateError> {
  const acquired: Array<UpdateOperation> = []
  const releaseAcquired = () =>
    Effect.forEach(
      acquired,
      (operation) =>
        releaseTargetLockEffect(
          directory,
          operation.targetContainer,
          operation.id
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("System update lock cleanup failed", cause)
          )
        ),
      { concurrency: "unbounded", discard: true }
    )

  return Effect.forEach(
    operations,
    (operation) =>
      acquireTargetLockEffect(directory, operation).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            acquired.push(operation)
          })
        )
      ),
    { discard: true }
  ).pipe(
    Effect.catch((cause) =>
      releaseAcquired().pipe(Effect.andThen(Effect.fail(cause)))
    ),
    Effect.onInterrupt(releaseAcquired),
    Effect.asVoid
  )
}

function failQueuedOperationsEffect(
  directory: string,
  operations: ReadonlyArray<UpdateOperation>,
  message: string
): Effect.Effect<void, RelaySystemUpdateError> {
  const finishedAt = new Date().toISOString()
  return Effect.forEach(
    operations,
    (operation) =>
      writeOperationEffect(directory, {
        ...operation,
        error: message,
        finishedAt,
        status: "failed",
      }).pipe(
        Effect.andThen(
          releaseTargetLockEffect(
            directory,
            operation.targetContainer,
            operation.id
          )
        )
      ),
    { concurrency: "unbounded", discard: true }
  )
}

function launchBatchHelperEffect(
  engine: DockerEngine,
  input: {
    batchId: string
    helperImage: string
    operationsDirectory: string
    volumesFrom: string
  },
  signal?: AbortSignal
): Effect.Effect<void, RelaySystemUpdateError> {
  return systemUpdateEffect(
    "start.launchHelper",
    runContainer(
      engine,
      {
        // The new release's updater, which always runs from its image.
        command: ["updater"],
        entrypoint: RELAY_EXECUTABLE,
        env: {
          KILN_UPDATE_DATA_DIR: input.operationsDirectory,
          KILN_UPDATE_BATCH_ID: input.batchId,
          KILN_CONTAINER_LOG_LIMIT: currentContainerLogLimit(),
        },
        // The helper runs the Relay image without its health endpoint.
        healthcheck: "none",
        image: input.helperImage,
        labels: { "io.kiln.update-helper": "true" },
        name: `kiln-updater-${input.batchId}`,
        volumesFrom: [input.volumesFrom],
      },
      { timeout: 90_000 }
    ),
    signal
  ).pipe(Effect.asVoid)
}

function readBatchEffect(
  directory: string,
  id: string
): Effect.Effect<UpdateBatch | null, RelaySystemUpdateError> {
  return systemUpdateOperation("batch.read", () =>
    readFile(join(directory, `${id}.batch.json`), "utf8")
  ).pipe(
    Effect.flatMap((text) =>
      Effect.try({
        try: () => {
          const decoded: unknown = JSON.parse(text)
          return decoded
        },
        catch: (cause) =>
          makeSystemUpdateError(
            "batch.decode",
            "The update batch record is invalid",
            cause
          ),
      })
    ),
    Effect.flatMap((decoded) =>
      isUpdateBatch(decoded)
        ? Effect.succeed(decoded)
        : systemUpdateFailure(
            "batch.decode",
            "The update batch record is invalid"
          )
    ),
    Effect.catch((cause) =>
      systemErrorCode(cause) === "ENOENT"
        ? Effect.succeed(null)
        : Effect.fail(cause)
    )
  )
}

function writeBatchEffect(
  directory: string,
  batch: UpdateBatch
): Effect.Effect<void, RelaySystemUpdateError> {
  const path = join(directory, `${batch.id}.batch.json`)
  const temporary = `${path}.${process.pid}.tmp`
  return systemUpdateOperation("batch.writeTemporary", () =>
    writeFile(temporary, `${JSON.stringify(batch, null, 2)}\n`, {
      mode: 0o600,
    })
  ).pipe(
    Effect.andThen(
      systemUpdateOperation("batch.commit", () => rename(temporary, path))
    ),
    Effect.uninterruptible,
    Effect.ensuring(
      removeBestEffortEffect(temporary, "System update batch cleanup failed")
    )
  )
}

function cleanupCompletedBatchEffect(
  engine: DockerEngine,
  directory: string,
  batchId: string
): Effect.Effect<void, RelaySystemUpdateError> {
  return Effect.gen(function* () {
    const batch = yield* readBatchEffect(directory, batchId)
    if (!batch) return
    const operations = yield* Effect.forEach(batch.operationIds, (id) =>
      readOperationEffect(directory, id)
    )
    if (
      operations.some(
        (operation) => !operation || operation.status === "running"
      )
    ) {
      return
    }
    if ((yield* helperStateEffect(engine, batchId)) !== "running") {
      yield* cleanupHelperEffect(engine, batchId)
    }
  })
}

function isDefiniteReleaseDowngrade(
  requestedVersion: string,
  currentVersion: string
): boolean {
  if (
    kilnReleaseVersionCore(requestedVersion) ===
      kilnReleaseVersionCore(currentVersion) &&
    isKilnNightlyVersion(requestedVersion) !==
      isKilnNightlyVersion(currentVersion)
  ) {
    // Same-line stable/nightly ordering depends on release publication time,
    // which Hearth validates before asking Relay to apply the update.
    return false
  }
  return compareKilnReleaseVersions(requestedVersion, currentVersion) === -1
}

function imageVersionMatchesRelease(
  imageVersion: string | undefined,
  releaseVersion: string
): boolean {
  if (imageVersion === releaseVersion) return true
  if (
    isKilnNightlyVersion(releaseVersion) ||
    !isKilnReleaseVersion(imageVersion) ||
    !isKilnNightlyVersion(imageVersion)
  ) {
    return false
  }
  return (
    kilnReleaseVersionCore(imageVersion) ===
    kilnReleaseVersionCore(releaseVersion)
  )
}

function updateEligibility(
  inspected: ContainerInspect,
  installation: InstallationIdentity,
  gitRepository: string
): {
  component: KilnComponent | null
  container: string
  currentImage: string
  currentVersion: string | null
  eligible: boolean
  installationId: string | null
  reason: string | null
  sameInstallation: boolean
} {
  const labels = inspected.Config.Labels ?? {}
  const component = kilnComponent(labels["io.kiln.component"])
  const currentImage = inspected.Config.Image
  const installationId = labels[KILN_INSTALLATION_LABEL]?.trim() || null
  // Containers created before Kiln generated installation IDs have no label,
  // nor does the Relay the installer starts. They stay updatable unless the
  // installation ID is fixed (KILN_INSTALLATION_ID, or Kiln installed on this
  // Relay) and they aren't the Relay's own, and their replacement gets the
  // label.
  const sameInstallation =
    installationId === (installation.installationId ?? null) ||
    (installationId === null &&
      (!installation.installationIdConfigured ||
        inspected.Id === installation.ownContainerId))
  const official = isKilnGitRepositorySource(
    labels["org.opencontainers.image.source"],
    gitRepository
  )
  const eligibleTag = component
    ? managedImageChannel(currentImage, component, gitRepository)
    : null

  return {
    component,
    container: inspected.Name.replace(/^\//u, ""),
    currentImage,
    currentVersion: labels["org.opencontainers.image.version"]?.trim() || null,
    eligible: Boolean(sameInstallation && component && official && eligibleTag),
    installationId,
    reason: !sameInstallation
      ? "The container belongs to a different Kiln installation."
      : !component
        ? "The container is not a Hearth or Relay image."
        : !official
          ? "Only public images from this distribution can be updated."
          : !eligibleTag
            ? "This container is pinned. Change it to :latest or :latest-nightly to enable one-click updates."
            : null,
    sameInstallation,
  }
}

// What `updateEligibility` makes of a container, as a channel.
function updateChannel(
  inspected: ContainerInspect,
  installation: InstallationIdentity,
  gitRepository: string
): RelayUpdateChannel {
  const eligibility = updateEligibility(inspected, installation, gitRepository)
  if (eligibility.eligible) {
    return eligibility.currentImage.endsWith(":latest-nightly")
      ? "latest-nightly"
      : "latest"
  }
  // Pinned only when it runs this distribution's own image under another
  // tag or a digest; a mirror's or a local retag's image is external, even
  // when it keeps the distribution's labels.
  const repository =
    eligibility.component &&
    kilnImageRepository(eligibility.component, gitRepository)
  return eligibility.sameInstallation &&
    repository &&
    (eligibility.currentImage.startsWith(`${repository}:`) ||
      eligibility.currentImage.startsWith(`${repository}@`)) &&
    isKilnGitRepositorySource(
      inspected.Config.Labels?.["org.opencontainers.image.source"],
      gitRepository
    )
    ? "pinned"
    : "external"
}

function inspectContainerEffect(
  engine: DockerEngine,
  container: string
): Effect.Effect<ContainerInspect, RelaySystemUpdateError> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(container)) {
    return systemUpdateFailure(
      "inspect.validate",
      "Invalid Docker container identifier"
    )
  }
  return inspectContainerDirectEffect(engine, container).pipe(
    Effect.catch((directCause) =>
      Effect.gen(function* () {
        const listed = yield* systemUpdateEffect(
          "inspect.listContainers",
          engine.listContainers()
        )
        if (listed.length === 0) return yield* Effect.fail(directCause)
        const inspected = yield* systemUpdateEffect(
          "inspect.inspectCandidates",
          engine.inspectContainers<unknown>(listed.map(({ Id }) => Id))
        )
        if (!inspected.every(isContainerInspect)) {
          return yield* systemUpdateFailure(
            "inspect.decodeCandidates",
            "Docker returned an invalid inspection response"
          )
        }
        const matches = inspected.filter(
          (candidate) => candidate.Config.Hostname === container
        )
        if (matches.length === 1 && matches[0]) return matches[0]
        if (matches.length > 1) {
          return yield* systemUpdateFailure(
            "inspect.resolveHostname",
            `More than one running Docker container uses hostname ${container}`
          )
        }
        return yield* Effect.fail(directCause)
      })
    )
  )
}

// Docker had no container by that ID or name, and none uses it as a hostname.
function isContainerMissing(cause: RelaySystemUpdateError): boolean {
  return (
    cause.phase === "inspect.inspectContainer" && isDockerNotFound(cause.cause)
  )
}

function inspectContainerDirectEffect(
  engine: DockerEngine,
  container: string
): Effect.Effect<ContainerInspect, RelaySystemUpdateError> {
  return systemUpdateEffect(
    "inspect.inspectContainer",
    engine.inspectContainer<unknown>(container)
  ).pipe(
    Effect.flatMap((inspected) =>
      isContainerInspect(inspected)
        ? Effect.succeed(inspected)
        : systemUpdateFailure(
            "inspect.decodeContainer",
            "Docker could not inspect the container"
          )
    )
  )
}

function pullAndVerifyImageEffect(
  engine: DockerEngine,
  image: string,
  expectedComponent: KilnComponent,
  gitRepository: string,
  signal?: AbortSignal
): Effect.Effect<ImageInspect, RelaySystemUpdateError> {
  return Effect.gen(function* () {
    yield* ensureNotAbortedEffect(signal)
    yield* systemUpdateEffect(
      "start.pullImage",
      engine.pullImage(image, { timeout: 10 * 60_000 }),
      signal
    )
    yield* ensureNotAbortedEffect(signal)
    const inspected = yield* systemUpdateEffect(
      "start.inspectImage",
      engine.inspectImage<unknown>(image),
      signal
    )
    if (!isImageInspect(inspected)) {
      return yield* systemUpdateFailure(
        "start.decodeImage",
        "Docker could not inspect the pulled image"
      )
    }
    const labels = inspected.Config?.Labels ?? {}
    if (
      !isKilnGitRepositorySource(
        labels["org.opencontainers.image.source"],
        gitRepository
      ) ||
      labels["io.kiln.component"] !== expectedComponent
    ) {
      return yield* systemUpdateFailure(
        "start.verifyImage",
        `The ${expectedComponent} image failed provenance checks`
      )
    }
    return inspected
  })
}

function releaseImageComponent(
  image: string,
  repository: string
): KilnComponent | null {
  for (const component of ["hearth", "relay"] as const) {
    const prefix = `${kilnImageRepository(component, repository)}@`
    if (
      image.startsWith(prefix) &&
      /^sha256:[a-f0-9]{64}$/u.test(image.slice(prefix.length))
    )
      return component
  }
  return null
}

/**
 * Takes `updates/<container>.lock` for `operation`. A Relay in platform mode
 * takes the same lock, by the same protocol, while it changes one of Kiln's
 * services (platform.ts), so the two never act on a container at once.
 */
export function acquireTargetLockEffect(
  directory: string,
  operation: Pick<UpdateOperation, "id" | "targetContainer">
): Effect.Effect<void, RelaySystemUpdateError> {
  const path = targetLockPath(directory, operation.targetContainer)
  return Effect.suspend(() => {
    const temporary = `${path}.${operation.id}.tmp`
    return Effect.gen(function* () {
      yield* systemUpdateOperation("lock.writeCandidate", () =>
        writeFile(temporary, `${operation.id}\n`, {
          flag: "wx",
          mode: 0o600,
        })
      )
      return yield* systemUpdateOperation("lock.acquire", () =>
        link(temporary, path)
      ).pipe(
        Effect.catch((cause) => {
          if (systemErrorCode(cause) !== "EEXIST") return Effect.fail(cause)
          return Effect.gen(function* () {
            const existingId = (yield* systemUpdateOperation("lock.read", () =>
              readFile(path, "utf8")
            )).trim()
            const existing = existingId
              ? yield* readOperationEffect(directory, existingId)
              : null
            if (!existing) {
              if (yield* lockIsOrphanedEffect(path)) {
                yield* releaseTargetLockEffect(
                  directory,
                  operation.targetContainer,
                  existingId
                )
                yield* removeBestEffortEffect(
                  temporary,
                  "System update lock cleanup failed"
                )
                return yield* acquireTargetLockEffect(directory, operation)
              }
              return yield* systemUpdateFailure(
                "lock.acquire",
                // A Relay in platform mode holds it while it repairs or
                // restarts one of Kiln's services (platform.ts).
                existingId.startsWith("platform-")
                  ? `Kiln is repairing ${operation.targetContainer}; try again in a moment`
                  : `An update is starting for ${operation.targetContainer}`
              )
            }
            if (existing.status === "running") {
              return yield* systemUpdateFailure(
                "lock.acquire",
                `An update is already running for ${operation.targetContainer}`
              )
            }
            yield* releaseTargetLockEffect(
              directory,
              operation.targetContainer,
              existingId
            )
            yield* removeBestEffortEffect(
              temporary,
              "System update lock cleanup failed"
            )
            return yield* acquireTargetLockEffect(directory, operation)
          })
        })
      )
    }).pipe(
      Effect.uninterruptible,
      Effect.ensuring(
        removeBestEffortEffect(temporary, "System update lock cleanup failed")
      )
    )
  })
}

function lockIsOrphanedEffect(
  path: string
): Effect.Effect<boolean, RelaySystemUpdateError> {
  return systemUpdateOperation("lock.stat", () => stat(path)).pipe(
    Effect.map((metadata) => Date.now() - metadata.mtimeMs > ORPHAN_LOCK_MS),
    Effect.catch((cause) =>
      systemErrorCode(cause) === "ENOENT"
        ? Effect.succeed(true)
        : Effect.fail(cause)
    )
  )
}

export function releaseTargetLockEffect(
  directory: string,
  targetContainer: string,
  operationId: string
): Effect.Effect<void, RelaySystemUpdateError> {
  const path = targetLockPath(directory, targetContainer)
  return systemUpdateOperation("lock.readForRelease", () =>
    readFile(path, "utf8")
  ).pipe(
    Effect.flatMap((owner) =>
      owner.trim() !== operationId
        ? Effect.void
        : systemUpdateOperation("lock.release", () => rm(path, { force: true }))
    ),
    Effect.catch((cause) =>
      systemErrorCode(cause) === "ENOENT" ? Effect.void : Effect.fail(cause)
    )
  )
}

function targetLockPath(directory: string, targetContainer: string): string {
  return join(directory, `${targetContainer}.lock`)
}

function helperStateEffect(
  engine: DockerEngine,
  id: string
): Effect.Effect<"running" | "stopped" | "unknown", RelaySystemUpdateError> {
  const helperName = `kiln-updater-${id}`
  return systemUpdateEffect(
    "status.inspectHelper",
    engine.inspectContainer<unknown>(helperName)
  ).pipe(
    Effect.flatMap((inspected) =>
      isHelperInspect(inspected)
        ? Effect.succeed(
            inspected.State?.Running
              ? ("running" as const)
              : ("stopped" as const)
          )
        : systemUpdateFailure(
            "status.decodeHelper",
            "Docker returned an invalid inspection response"
          )
    ),
    Effect.catch(() =>
      systemUpdateEffect(
        "status.findHelper",
        engine.listContainers({
          all: true,
          filters: { name: [`^/${helperName}$`] },
        })
      ).pipe(
        Effect.map((listed) =>
          listed.length > 0 ? ("unknown" as const) : ("stopped" as const)
        ),
        Effect.catch(() => Effect.succeed("unknown" as const))
      )
    )
  )
}

function cleanupHelperEffect(
  engine: DockerEngine,
  id: string
): Effect.Effect<void> {
  return systemUpdateEffect(
    "helper.cleanup",
    engine.removeContainer(`kiln-updater-${id}`, { force: true })
  ).pipe(
    Effect.asVoid,
    Effect.catch((cause) =>
      Effect.logWarning("System update helper cleanup failed", cause)
    )
  )
}

function operationIsStale(operation: UpdateOperation): boolean {
  const startedAt = Date.parse(operation.startedAt)
  return Number.isFinite(startedAt) && Date.now() - startedAt > STALE_UPDATE_MS
}

function readOperationEffect(
  directory: string,
  id: string
): Effect.Effect<UpdateOperation | null, RelaySystemUpdateError> {
  return systemUpdateOperation("operation.read", () =>
    readFile(join(directory, `${id}.json`), "utf8")
  ).pipe(
    Effect.flatMap((text) =>
      Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: (cause) =>
          makeSystemUpdateError(
            "operation.decode",
            "The update operation record is invalid",
            cause
          ),
      })
    ),
    // Its ID names the files beside it, such as its counted marker, so
    // it must be the one its own file is named by.
    Effect.flatMap((decoded) =>
      isUpdateOperation(decoded) && decoded.id === id
        ? Effect.succeed(decoded)
        : systemUpdateFailure(
            "operation.decode",
            "The update operation record is invalid"
          )
    ),
    Effect.catch((cause) =>
      systemErrorCode(cause) === "ENOENT"
        ? Effect.succeed(null)
        : Effect.fail(cause)
    )
  )
}

function writeOperationEffect(
  directory: string,
  operation: UpdateOperation
): Effect.Effect<void, RelaySystemUpdateError> {
  const path = join(directory, `${operation.id}.json`)
  const temporary = `${path}.${process.pid}.tmp`
  return Effect.gen(function* () {
    yield* systemUpdateOperation("operation.writeTemporary", () =>
      writeFile(temporary, `${JSON.stringify(operation, null, 2)}\n`, {
        mode: 0o600,
      })
    )
    yield* systemUpdateOperation("operation.commit", () =>
      rename(temporary, path)
    ).pipe(Effect.uninterruptible)
  }).pipe(
    Effect.uninterruptible,
    Effect.ensuring(
      removeBestEffortEffect(
        temporary,
        "System update operation cleanup failed"
      )
    )
  )
}

function ensureNotAbortedEffect(
  signal: AbortSignal | undefined
): Effect.Effect<void, RelaySystemUpdateError> {
  return signal?.aborted
    ? systemUpdateFailure(
        "request.cancelled",
        abortReason(signal).message,
        abortReason(signal)
      )
    : Effect.void
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Relay request was cancelled")
}

function errorCode(cause: unknown): string | null {
  if (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string"
  ) {
    return cause.code
  }
  return null
}

function systemErrorCode(cause: RelaySystemUpdateError): string | null {
  return errorCode(cause.cause)
}

function systemUpdateOperation<TResult>(
  phase: string,
  run: () => Promise<TResult>
): Effect.Effect<TResult, RelaySystemUpdateError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => makeSystemUpdateError(phase, undefined, cause),
  })
}

/**
 * A Docker request as a step of an update, failing with its phase; with a
 * signal, it stops when the request that started the update is cancelled.
 */
function systemUpdateEffect<A>(
  phase: string,
  operation: Effect.Effect<A, Error>,
  signal?: AbortSignal
): Effect.Effect<A, RelaySystemUpdateError> {
  const mapped = operation.pipe(
    Effect.mapError((cause) => makeSystemUpdateError(phase, undefined, cause))
  )
  if (!signal) return mapped
  const cancelled = Effect.callback<never, RelaySystemUpdateError>((resume) => {
    const abort = () =>
      resume(
        systemUpdateFailure(
          "request.cancelled",
          abortReason(signal).message,
          abortReason(signal)
        )
      )
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener("abort", abort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", abort))
  })
  return Effect.raceFirst(mapped, cancelled)
}

function systemUpdateFailure(
  phase: string,
  reason: string,
  cause?: unknown
): Effect.Effect<never, RelaySystemUpdateError> {
  return Effect.fail(makeSystemUpdateError(phase, reason, cause))
}

function makeSystemUpdateError(
  phase: string,
  reason: string | undefined,
  cause: unknown
): RelaySystemUpdateError {
  return cause instanceof RelaySystemUpdateError
    ? cause
    : RelaySystemUpdateError.make({
        phase,
        reason:
          reason ??
          (cause instanceof Error ? cause.message : "System update failed"),
        cause,
        rollbackFailures: [],
      })
}

function removeBestEffortEffect(
  path: string,
  warning: string
): Effect.Effect<void> {
  return systemUpdateOperation("cleanup.removeTemporary", () =>
    rm(path, { force: true })
  ).pipe(
    Effect.asVoid,
    Effect.catch((cause) => Effect.logWarning(warning, cause))
  )
}

function isContainerInspect(value: unknown): value is ContainerInspect {
  if (!isRecord(value) || !isRecord(value.Config)) return false
  return (
    typeof value.Config.Image === "string" &&
    optionalString(value.Config.Hostname) &&
    stringRecordOrNull(value.Config.Labels) &&
    typeof value.Id === "string" &&
    typeof value.Name === "string"
  )
}

function isImageInspect(value: unknown): value is ImageInspect {
  if (!isRecord(value) || !optionalString(value.Id)) return false
  if (value.Config === undefined) return true
  return isRecord(value.Config) && stringRecordOrNull(value.Config.Labels)
}

function isHelperInspect(value: unknown): value is HelperInspect {
  if (!isRecord(value)) return false
  if (value.State === undefined) return true
  return (
    isRecord(value.State) &&
    (value.State.Running === undefined ||
      typeof value.State.Running === "boolean")
  )
}

function isUpdateOperation(value: unknown): value is UpdateOperation {
  if (!isRecord(value)) return false
  return (
    optionalString(value.batchId) &&
    (value.component === "hearth" || value.component === "relay") &&
    (value.countable === undefined || typeof value.countable === "boolean") &&
    (value.error === null || typeof value.error === "string") &&
    optionalString(value.phase) &&
    (value.finishedAt === null || typeof value.finishedAt === "string") &&
    typeof value.id === "string" &&
    optionalString(value.installationId) &&
    typeof value.previousImage === "string" &&
    optionalString(value.previousImageId) &&
    optionalString(value.helperImage) &&
    typeof value.requestedImage === "string" &&
    optionalString(value.requestId) &&
    (value.rolledBack === undefined || typeof value.rolledBack === "boolean") &&
    typeof value.startedAt === "string" &&
    (value.status === "failed" ||
      value.status === "running" ||
      value.status === "succeeded") &&
    typeof value.targetContainer === "string" &&
    optionalString(value.targetReference) &&
    typeof value.version === "string"
  )
}

function isUpdateBatch(value: unknown): value is UpdateBatch {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    Array.isArray(value.operationIds) &&
    value.operationIds.every((id) => typeof id === "string")
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string"
}

function stringRecordOrNull(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isRecord(value) &&
      Object.values(value).every(
        (entry) => entry === undefined || typeof entry === "string"
      ))
  )
}

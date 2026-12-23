import {
  longestWorkWaitMs,
  type RelayWork,
  type RelayWorkWait,
} from "@workspace/contracts"
import { Clock, Deferred, Effect } from "effect"

import type { OperationLanes } from "./operation-lanes.js"

// What a restart of the Relay cuts off and nothing takes up again, by the
// names its work has in the lanes. Backups being made or deleted go back in
// their queue and run again, so they aren't here.
const deployments = new Set([
  "app.deployment",
  "app.provision",
  "database.provision",
  // A game server's, a database's or a tunnel's. An App's is taken and done
  // at once: its build is `app.deployment`.
  "instance.deploy",
  "instance.provision",
  // A change of Brick.
  "instance.startup.write",
])
const restores = new Set([
  "backup.restore",
  "platform.restore",
  "transfer.pull.install",
])

const checkInterval = "1 second"

/**
 * One update's or restart's hold on what the Relay may begin. Only its own
 * end lets go of it, never that of another before or beside it.
 */
export type RestartReservation = {
  /** Stops reporting its wait, as what it waited for has begun. */
  readonly began: () => void
  /** Admits work again, as what was to take the Relay down failed. */
  readonly finished: () => void
  /**
   * Waits until nothing runs that a restart would cut off, `waitMs` pass, or
   * someone ends it. It's reported until `began` or `finished`, so nothing
   * new is sent before the Relay goes down.
   */
  readonly wait: (
    what: RelayWorkWait["before"],
    waitMs: number
  ) => Effect.Effect<void>
}

/**
 * What the Relay would cut off by restarting, and the wait for it to finish
 * before an update, a restart, or a restart of its host. Hearth sends it
 * nothing new to deploy while one waits.
 */
export class RestartWait {
  readonly #changed: () => void
  readonly #lanes: OperationLanes
  #admitted = 0
  readonly #reservations = new Set<RestartReservation>()
  #waiting: {
    readonly by: RestartReservation
    readonly ended: Deferred.Deferred<void>
    readonly wait: RelayWorkWait
  } | null = null

  constructor(lanes: OperationLanes, changed: () => void) {
    this.#changed = changed
    this.#lanes = lanes
  }

  /**
   * Admits nothing more, from before the last look at what runs until the
   * Relay is down, or `finished` when it doesn't go down after all.
   */
  reserve(): RestartReservation {
    const reservation: RestartReservation = {
      began: () => this.#began(reservation),
      finished: () => {
        this.#reservations.delete(reservation)
        this.#began(reservation)
      },
      wait: (what, waitMs) => this.#waitFor(reservation, what, waitMs),
    }
    this.#reservations.add(reservation)
    return reservation
  }

  /**
   * Asked before anything begins, or is taken from its queue on disk, that
   * can't be made again once it's cut off: a restore or a first install.
   * Null when the Relay is about to go down, and it stays where it is.
   * Otherwise a restart waits for it from here on, though its lanes don't
   * know of it yet, until the function answered is called.
   */
  admit(): (() => void) | null {
    if (this.reserved) return null
    this.#admitted++
    let running = true
    return () => {
      if (running) this.#admitted--
      running = false
    }
  }

  get reserved(): boolean {
    return this.#reservations.size > 0
  }

  /** What runs, or waits its turn to, and what waits for it. */
  work(): RelayWork {
    const { active, waiting } = this.#lanes.describe()
    const labels = [...active, ...waiting].map(({ label }) => label)
    return {
      deployments: labels.filter((label) => deployments.has(label)).length,
      restores: labels.filter((label) => restores.has(label)).length,
      wait: this.#waiting?.wait ?? null,
    }
  }

  /** Whether waiting for up to `waitMs` would wait for anything. */
  needed(waitMs: number): boolean {
    return waitMs > 0 && this.#busy()
  }

  #waitFor(
    by: RestartReservation,
    what: RelayWorkWait["before"],
    waitMs: number
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      // What can't be made again may have begun since Hearth worked out how
      // long to wait, as while an update's images were pulled.
      const limit =
        this.#admitted > 0 || this.work().restores > 0
          ? longestWorkWaitMs
          : Math.min(waitMs, longestWorkWaitMs)
      const ended = yield* Deferred.make<void>()
      const now = yield* Clock.currentTimeMillis
      this.#waiting = {
        by,
        ended,
        wait: { before: what, until: new Date(now + limit).toISOString() },
      }
      this.#changed()
      yield* Effect.annotateCurrentSpan({
        "relay.wait.before": what,
        "relay.wait.limit_ms": limit,
      })
      yield* Effect.sleep(checkInterval).pipe(
        Effect.repeat({ while: () => this.#busy() }),
        Effect.raceFirst(Deferred.await(ended)),
        Effect.timeoutOption(limit)
      )
      const { deployments: left, restores: leftRestores } = this.work()
      yield* Effect.annotateCurrentSpan({
        "relay.wait.deployments_cut_off": left,
        "relay.wait.restores_cut_off": leftRestores,
      })
    }).pipe(Effect.withSpan("Relay.waitBeforeRestart"))
  }

  #began(by: RestartReservation): void {
    if (this.#waiting?.by !== by) return
    this.#waiting = null
    this.#changed()
  }

  /** Has `what` go ahead now. False when that isn't what waits. */
  end(what: RelayWorkWait["before"]): Effect.Effect<boolean> {
    return this.#waiting?.wait.before === what
      ? Deferred.succeed(this.#waiting.ended, undefined)
      : Effect.succeed(false)
  }

  #busy(): boolean {
    const { deployments: deploying, restores: restoring } = this.work()
    return this.#admitted + deploying + restoring > 0
  }
}

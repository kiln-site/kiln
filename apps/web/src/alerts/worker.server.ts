import { Clock, Effect, Metric, Option, Ref, Schedule } from "effect"
import type { Duration } from "effect"

import {
  decideAlerts,
  type AlertPatience,
  type AlertReading,
  type AlertsPending,
} from "@/alerts/decisions"
import {
  endAlertEffect,
  openAlertEffect,
  openAlertsEffect,
  pruneAlertsEffect,
  updateAlertEffect,
} from "@/effect/alerts"
import type { Database } from "@/effect/database"
import { forkAppWorker } from "@/effect/runtime"
import type { AlertSubject } from "@/lib/alerts"
import type { AlertContent, AlertKind } from "@/lib/notifications"

/**
 * One thing Kiln watches, for alerts of the kinds only it opens and ends. It
 * reads everything that's wrong each time, rather than following changes, so
 * a Hearth that was away, or missed something, catches up with one look.
 */
export interface AlertSource<E = unknown> {
  readonly every: Duration.Input
  readonly kinds: ReadonlyArray<AlertKind>
  readonly name: string
  readonly patience: AlertPatience
  readonly read: Effect.Effect<AlertReading, E, Database>
}

const changes = Metric.counter("hearth.alerts", {
  attributes: { unit: "{alert}" },
  description: "Alerts Hearth opened and ended, by kind",
  incremental: true,
})
const countChange = (kind: AlertKind, change: "ended" | "opened") =>
  Metric.update(Metric.withAttributes(changes, { change, kind }), 1)

/** Looks at a source once and opens and ends its alerts accordingly. */
export const watchSourceEffect = Effect.fnUntraced(function* <E>(
  source: AlertSource<E>,
  pending: Ref.Ref<AlertsPending>
) {
  // Looking is quiet, so an idle Hearth exports no traces; what it changes
  // is traced.
  const [reading, open] = yield* Effect.all([
    source.read,
    openAlertsEffect(source.kinds),
  ]).pipe(Effect.withTracerEnabled(false))
  const decided = decideAlerts({
    now: yield* Clock.currentTimeMillis,
    open: new Set(open.keys()),
    patience: source.patience,
    pending: yield* Ref.get(pending),
    reading,
  })
  yield* Ref.set(pending, decided.pending)
  for (const condition of decided.opening) {
    yield* openAlertEffect(condition)
    yield* countChange(condition.subject.kind, "opened")
  }
  for (const { key, subject } of reading.conditions) {
    const alert = open.get(key)
    if (alert && !sameSubject(alert, subject))
      yield* updateAlertEffect(alert.alertId, subject)
  }
  for (const { key, recovered } of decided.ending) {
    const alert = open.get(key)
    if (!alert) continue
    yield* endAlertEffect(alert, recovered)
    yield* countChange(alert.kind, "ended")
  }
})

function sameSubject(alert: AlertContent, subject: AlertSubject) {
  const { alertId: _id, openedAt: _at, resolvedAt: _end, ...current } = alert
  return JSON.stringify(sorted(current)) === JSON.stringify(sorted(subject))
}

const sorted = (value: object) =>
  Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1))

// Each source on its own, so one that's slow or failing holds up no other.
const runSource = (source: AlertSource) =>
  Effect.gen(function* () {
    const pending = yield* Ref.make<AlertsPending>(new Map())
    const failure = yield* Ref.make(Option.none<string>())
    yield* watchSourceEffect(source, pending).pipe(
      Effect.andThen(Ref.set(failure, Option.none())),
      Effect.andThen(Clock.currentTimeMillis),
      Effect.tap((now) =>
        Effect.sync(() => {
          workerState.__kilnAlertsLookedAt = now
        })
      ),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          // It fails again every time while MySQL is down: say so once.
          const message = String(cause)
          const last = yield* Ref.getAndSet(failure, Option.some(message))
          if (Option.getOrNull(last) !== message)
            yield* Effect.logWarning(
              `Could not check for alerts: ${source.name}`,
              cause
            )
        })
      ),
      Effect.repeat(Schedule.spaced(source.every))
    )
  }).pipe(Effect.asVoid)

// Process-wide, so a reloaded module doesn't start the workers twice.
const workerState = globalThis as typeof globalThis & {
  __kilnAlertsLookedAt?: number
  __kilnAlertsStarted?: boolean
}

/**
 * When a source was last looked at without failing, which takes the workers
 * and the database: null until one has been.
 */
export const lastAlertLookAt = (): number | null =>
  workerState.__kilnAlertsLookedAt ?? null

export function startAlerts(sources: ReadonlyArray<AlertSource>): void {
  if (workerState.__kilnAlertsStarted) return
  workerState.__kilnAlertsStarted = true
  for (const source of sources) forkAppWorker(runSource(source))
  forkAppWorker(
    pruneAlertsEffect().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not forget old alerts", cause)
      ),
      Effect.repeat(Schedule.spaced("6 hours")),
      Effect.asVoid
    )
  )
}

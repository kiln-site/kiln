import { Clock, Effect, Metric, Option, Ref, Schedule } from "effect"

import { forkAppWorker } from "@/effect/runtime"
import {
  pruneUptimeEffect,
  publishUptimeChange,
  recordUptimeEffect,
  uptimeRecordsEffect,
  type UptimeCounts,
  type UptimeRecord,
} from "@/effect/uptime"
import {
  activeRelayRoute,
  isRelayUpdating,
  relayConnected,
  relayConnectionState,
  relayReportsPaused,
} from "@/lib/relay-connection"
import {
  listPersistedRelaysEffect,
  type PersistedRelay,
} from "@/lib/relay-registry"
import { uptimePreferenceDefaults } from "@/lib/uptime"
import { appChecksEffect } from "@/uptime/app-checks.server"
import {
  nextStanding,
  pausedStanding,
  relayCheckDue,
  relaysConnectWithinMs,
  uptimeChecks,
  type RelayReading,
} from "@/uptime/decisions"

const tickEvery = "5 seconds"

/**
 * What Hearth sees of a Relay, or null while that says nothing: one that
 * replaces itself is expected to go away.
 */
function readRelay({ enabled, id }: PersistedRelay): RelayReading | null {
  // By this Hearth, or another it's paired with.
  if (!enabled || relayReportsPaused(id))
    return { detail: null, state: "paused" }
  if (relayConnected(id)) {
    const latencyMs = activeRelayRoute(id)?.latencyMs ?? null
    return {
      detail: null,
      latencyMs: latencyMs === null ? null : Math.round(latencyMs),
      state: "up",
    }
  }
  if (isRelayUpdating(id)) return null
  return {
    detail:
      relayConnectionState(id).lastError?.slice(0, 200) ||
      "Hearth can't reach it",
    latencyMs: null,
    state: "down",
  }
}

/**
 * Counts whether Hearth reaches each Relay. It asks nothing of them: their
 * connections are pinged all the time as it is.
 */
const checkRelaysEffect = Effect.fnUntraced(function* (
  hearthStartedAt: number
) {
  const now = yield* Clock.currentTimeMillis
  const [relays, records] = yield* Effect.all([
    listPersistedRelaysEffect(),
    uptimeRecordsEffect("relays"),
  ])
  let changed = false
  const found: Array<UptimeRecord & { counts: UptimeCounts }> = []
  for (const relay of relays) {
    const previous = records.get(relay.id) ?? null
    const reading = readRelay(relay)
    if (
      !reading ||
      (reading.state === "down" &&
        now - hearthStartedAt < relaysConnectWithinMs) ||
      !relayCheckDue(
        previous,
        reading,
        now,
        uptimePreferenceDefaults.intervalSeconds * 1000 - 2_500
      )
    )
      continue
    const { counts, standing } =
      reading.state === "paused"
        ? {
            counts: { down: 0, up: 0 },
            standing: pausedStanding(previous, now),
          }
        : nextStanding(
            previous,
            reading,
            now,
            uptimePreferenceDefaults.failures
          )
    // A first miss shows too, as reconnecting.
    changed ||=
      previous?.state !== standing.state ||
      previous.failures > 0 !== standing.failures > 0
    found.push({
      ...standing,
      checkedAt: now,
      counts: { ...counts, latencyMs: standing.latencyMs },
      instanceId: relay.id,
      relayId: relay.id,
      routed: true,
      url: "",
      vantages: [],
    })
    yield* Metric.update(
      Metric.withAttributes(uptimeChecks, {
        kind: "relay",
        state: standing.state,
      }),
      1
    )
  }
  yield* recordUptimeEffect(found)
  if (changed) publishUptimeChange()
})

/** Runs this again and again, whatever becomes of one run. */
const keepChecking = <TRequirements>(
  check: Effect.Effect<void, unknown, TRequirements>
) =>
  Effect.gen(function* () {
    const failure = yield* Ref.make(Option.none<string>())
    yield* check.pipe(
      // Quiet, so an idle Hearth exports no traces.
      Effect.withTracerEnabled(false),
      Effect.andThen(Ref.set(failure, Option.none())),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          // It fails again every time while MySQL is down: say so once.
          const message = String(cause)
          const last = yield* Ref.getAndSet(failure, Option.some(message))
          if (Option.getOrNull(last) !== message)
            yield* Effect.logWarning("Could not check uptime", cause)
        })
      ),
      Effect.repeat(Schedule.spaced(tickEvery))
    )
  })

// Process-wide, so a reloaded module doesn't start the worker twice.
const workerState = globalThis as typeof globalThis & {
  __kilnUptimeStarted?: boolean
}

/** Starts checking Apps and Relays, for as long as Hearth runs. */
export function startUptimeChecks(): void {
  if (workerState.__kilnUptimeStarted) return
  workerState.__kilnUptimeStarted = true
  forkAppWorker(
    Effect.gen(function* () {
      yield* keepChecking(yield* appChecksEffect())
    }).pipe(Effect.asVoid)
  )
  forkAppWorker(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis
      yield* keepChecking(checkRelaysEffect(startedAt))
    }).pipe(Effect.asVoid)
  )
  forkAppWorker(
    pruneUptimeEffect().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not forget old uptime", cause)
      ),
      Effect.repeat(Schedule.spaced("6 hours")),
      Effect.asVoid
    )
  )
}

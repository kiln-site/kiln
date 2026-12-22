import { createHash } from "node:crypto"

import {
  relayProxyConfigurationSchema,
  relayUptimeCheckResultSchema,
  uptimeChecksPerRequest,
  type UptimeCheck,
  type UptimeCheckResult,
} from "@workspace/contracts"
import { primaryWebRoute } from "@workspace/contracts/web-routes"
import { Clock, Effect, Metric, Option, Ref, Schedule } from "effect"

import { listAppRecordsEffect } from "@/effect/managed-apps"
import { loadPrimaryAddressesEffect } from "@/effect/primary-addresses"
import { promiseEffect } from "@/effect/promise"
import { forkAppWorker } from "@/effect/runtime"
import {
  forgetUptimeRecordsEffect,
  pruneUptimeEffect,
  publishUptimeChange,
  recordUptimeEffect,
  uptimeRecordsEffect,
  uptimeSettingsEffect,
  type UptimeCounts,
  type UptimeRecord,
} from "@/effect/uptime"
import {
  relayConnected,
  relayInstanceHealth,
  relayRpc,
} from "@/lib/relay-connection"
import {
  listPersistedRelaysEffect,
  type PersistedRelay,
} from "@/lib/relay-registry"
import {
  uptimeDefaults,
  type UptimeSettings,
  type UptimeVantage,
} from "@/lib/uptime"
import { judgeCheck, nextStanding, pausedStanding } from "@/uptime/decisions"

// How many Relays check each App, so one's own trouble is outvoted.
const vantagesPerApp = 3
const tickEvery = "5 seconds"
const readTargetsEveryMs = 60_000
const requestTimeoutMs = 30_000

/** An App with a public address, and where it was last known. */
interface UptimeTarget {
  readonly appId: string
  readonly relayId: string
  readonly url: string
}

const checks = Metric.counter("hearth.uptime.checks", {
  attributes: { unit: "{check}" },
  description: "Checks of Apps' public addresses, by what they found",
  incremental: true,
})

/**
 * The Apps with a web route, and the primary one's address. A Relay that's
 * away keeps those it had: whether its Apps can still be reached is the
 * question then.
 */
const readTargetsEffect = Effect.fnUntraced(function* (
  relays: ReadonlyArray<PersistedRelay>,
  records: ReadonlyMap<string, UptimeRecord>
) {
  const [apps, primaries] = yield* Effect.all([
    listAppRecordsEffect(),
    loadPrimaryAddressesEffect("app"),
  ])
  const found = yield* Effect.forEach(
    relays,
    (relay) => {
      const own = apps.filter(({ relayId }) => relayId === relay.id)
      if (!own.length) return Effect.succeed([])
      const known = own.flatMap(({ appId }): Array<UptimeTarget> => {
        const record = records.get(appId)
        return record?.relayId === relay.id
          ? [{ appId, relayId: relay.id, url: record.url }]
          : []
      })
      if (!relayConnected(relay.id)) return Effect.succeed(known)
      return promiseEffect(async () =>
        relayProxyConfigurationSchema.parse(
          await relayRpc(relay, "relay.proxy.config.read", {}, 15_000)
        )
      ).pipe(
        Effect.map(({ routes }) =>
          own.flatMap(({ appId }): Array<UptimeTarget> => {
            const primary = primaries.get(appId)
            const route = primaryWebRoute(
              routes.filter(
                ({ owner }) => owner.kind === "app" && owner.id === appId
              ),
              primary?.kind === "route" ? primary.ref : null
            )
            return route
              ? [
                  {
                    appId,
                    relayId: relay.id,
                    url: `https://${route.hostname}${route.path ?? ""}`,
                  },
                ]
              : []
          })
        ),
        Effect.catch(() => Effect.succeed(known))
      )
    },
    { concurrency: 8 }
  )
  return found.flat()
})

/** The address to ask for, with the path someone chose. */
function checkedUrl(url: string, settings: UptimeSettings): string {
  return settings.path === null ? url : new URL(settings.path, url).href
}

/**
 * The Relays to ask about an App: others than its own, the same few each
 * time so its latency compares, spread evenly over all Apps. Its own only
 * when there is no other.
 */
function vantagesFor(
  target: UptimeTarget,
  connected: ReadonlyArray<PersistedRelay>
): Array<PersistedRelay> {
  const others = connected.filter(({ id }) => id !== target.relayId)
  if (!others.length) return [...connected]
  const rank = ({ id }: PersistedRelay) =>
    createHash("sha1").update(`${target.appId}:${id}`).digest("hex")
  return others
    .map((relay) => [rank(relay), relay] as const)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .slice(0, vantagesPerApp)
    .map(([, relay]) => relay)
}

/** Asks one Relay about all of these, or answers none if it can't. */
const askRelayEffect = (
  relay: PersistedRelay,
  asked: ReadonlyArray<UptimeCheck>
): Effect.Effect<ReadonlyArray<UptimeCheckResult>> => {
  const requests: Array<ReadonlyArray<UptimeCheck>> = []
  for (let at = 0; at < asked.length; at += uptimeChecksPerRequest)
    requests.push(asked.slice(at, at + uptimeChecksPerRequest))
  return Effect.forEach(
    requests,
    (some) =>
      promiseEffect(async () =>
        relayUptimeCheckResultSchema.parse(
          await relayRpc(
            relay,
            "relay.uptime.check",
            { checks: some },
            requestTimeoutMs
          )
        )
      ).pipe(
        Effect.map(({ results }) => results),
        // It went away meanwhile. The others still tell.
        Effect.catch(() => Effect.succeed([]))
      ),
    { concurrency: 2 }
  ).pipe(Effect.map((results) => results.flat()))
}

interface UptimeMemory {
  readonly readAt: number
  readonly targets: ReadonlyArray<UptimeTarget>
}

/** Checks every App that's due, once. */
const checkDueEffect = Effect.fnUntraced(function* (
  memory: Ref.Ref<UptimeMemory>
) {
  const startedAt = yield* Clock.currentTimeMillis
  const [persisted, records, settings] = yield* Effect.all([
    listPersistedRelaysEffect(),
    uptimeRecordsEffect(),
    uptimeSettingsEffect(),
  ])
  const relays = persisted.filter(({ enabled }) => enabled)
  let { targets, readAt } = yield* Ref.get(memory)
  if (startedAt - readAt >= readTargetsEveryMs) {
    targets = yield* readTargetsEffect(relays, records)
    readAt = startedAt
    yield* Ref.set(memory, { readAt, targets })
  }
  const settingsOf = (appId: string) => settings.get(appId) ?? uptimeDefaults
  const watched = targets.filter(({ appId }) => settingsOf(appId).enabled)
  const watchedIds = new Set(watched.map(({ appId }) => appId))
  const gone = [...records.keys()].filter((appId) => !watchedIds.has(appId))
  yield* forgetUptimeRecordsEffect(gone)

  const due = watched.flatMap((target) => {
    const { intervalSeconds } = settingsOf(target.appId)
    const url = checkedUrl(target.url, settingsOf(target.appId))
    const record = records.get(target.appId)
    // What another address did says nothing about this one.
    const previous = record?.url === target.url ? record : null
    // A tick early rather than one late.
    const isDue =
      !previous ||
      startedAt - previous.checkedAt >= intervalSeconds * 1000 - 2_500
    return isDue ? [{ previous, target, url }] : []
  })
  if (!due.length) {
    if (gone.length) publishUptimeChange()
    return
  }

  const stopped = new Set(
    relays.flatMap(({ id }) =>
      (relayInstanceHealth(id) ?? []).flatMap((instance) =>
        instance.type === "app" && instance.state === "stopped"
          ? [instance.id]
          : []
      )
    )
  )
  // While its Relay is away, one that was stopped still is.
  const isPaused = ({ previous, target }: (typeof due)[number]) =>
    stopped.has(target.appId) ||
    (previous?.state === "paused" &&
      relayInstanceHealth(target.relayId) === null)

  const connected = relays.filter(({ id }) => relayConnected(id))
  const asked = new Map<string, Array<UptimeCheck>>()
  for (const app of due) {
    if (isPaused(app)) continue
    for (const { id } of vantagesFor(app.target, connected)) {
      const list = asked.get(id) ?? []
      asked.set(id, list)
      list.push({
        expectedStatus: settingsOf(app.target.appId).expectedStatus,
        id: app.target.appId,
        url: app.url,
      })
    }
  }
  const answers = new Map<string, Array<UptimeVantage>>()
  const relayOf = new Map(due.map(({ target }) => [target.appId, target]))
  yield* Effect.forEach(
    connected.filter(({ id }) => asked.has(id)),
    (relay) =>
      askRelayEffect(relay, asked.get(relay.id) ?? []).pipe(
        Effect.map((results) => {
          for (const { id, status: _status, ...result } of results) {
            const seen = answers.get(id) ?? []
            answers.set(id, seen)
            seen.push({
              ...result,
              relayId: relay.id,
              self: relayOf.get(id)?.relayId === relay.id,
            })
          }
        })
      ),
    { concurrency: "unbounded", discard: true }
  )

  const checkedAt = yield* Clock.currentTimeMillis
  let changed = gone.length > 0
  const found: Array<UptimeRecord & { counts: UptimeCounts }> = []
  for (const app of due) {
    const { previous, target } = app
    const vantages = answers.get(target.appId) ?? []
    const { counts, standing } = isPaused(app)
      ? {
          counts: { down: 0, up: 0 },
          standing: pausedStanding(previous, checkedAt),
        }
      : nextStanding(
          previous,
          judgeCheck(vantages),
          checkedAt,
          settingsOf(target.appId).failures
        )
    changed ||= previous?.state !== standing.state
    found.push({
      ...standing,
      appId: target.appId,
      // From when it was asked, so a slow answer doesn't put off the next.
      checkedAt: startedAt,
      counts: { ...counts, latencyMs: standing.latencyMs },
      relayId: target.relayId,
      url: target.url,
      vantages,
    })
    yield* Metric.update(
      Metric.withAttributes(checks, { state: standing.state }),
      1
    )
  }
  yield* recordUptimeEffect(found)
  // Pages that are open refresh on their own as checks go by; only what
  // changed is worth waking them for.
  if (changed) publishUptimeChange()
})

// Process-wide, so a reloaded module doesn't start the worker twice.
const workerState = globalThis as typeof globalThis & {
  __kilnUptimeStarted?: boolean
}

/** Starts checking Apps' public addresses, for as long as Hearth runs. */
export function startUptimeChecks(): void {
  if (workerState.__kilnUptimeStarted) return
  workerState.__kilnUptimeStarted = true
  forkAppWorker(
    Effect.gen(function* () {
      const memory = yield* Ref.make<UptimeMemory>({ readAt: 0, targets: [] })
      const failure = yield* Ref.make(Option.none<string>())
      yield* checkDueEffect(memory).pipe(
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

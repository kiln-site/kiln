import {
  relayProxyConfigurationSchema,
  relayUptimeCheckResultSchema,
  uptimeCheckSchema,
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
  appsBeingCopiedEffect,
  forgetUptimeRecordsEffect,
  pruneUptimeEffect,
  publishUptimeChange,
  recordUptimeEffect,
  uptimeRecordsEffect,
  uptimeMonitorsEffect,
  type UptimeCounts,
  type UptimeRecord,
} from "@/effect/uptime"
import {
  activeRelayRoute,
  isRelayUpdating,
  relayConnected,
  relayConnectionState,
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
import {
  chooseVantages,
  judgeCheck,
  nextStanding,
  pausedStanding,
  relayCheckDue,
  type RelayReading,
} from "@/uptime/decisions"

const tickEvery = "5 seconds"
const readTargetsEveryMs = 60_000
// Longer than a Relay gives an address to answer. It checks all of a request at
// once, so only one that hangs takes this long.
const requestTimeoutMs = 15_000
const requestsAtOnce = 4
// Relays take a moment to connect to a Hearth that just started. Until then
// one that's missing says nothing.
const relaysConnectWithinMs = 30_000

/** An App with a public address, and where it was last known. */
interface UptimeTarget {
  readonly appId: string
  readonly relayId: string
  readonly url: string
}

const checks = Metric.counter("hearth.uptime.checks", {
  attributes: { unit: "{check}" },
  description: "Checks of Apps and Relays, by what they found",
  incremental: true,
})

/**
 * The Apps with a web route, and the primary one's address, and those checked
 * before that have none now. A Relay that's away keeps those it had: whether
 * its Apps can still be reached is the question then. So does one that's
 * paused, for once it's back.
 */
const readTargetsEffect = Effect.fnUntraced(function* (
  relays: ReadonlyArray<PersistedRelay>
) {
  const [apps, primaries, records] = yield* Effect.all([
    listAppRecordsEffect(),
    loadPrimaryAddressesEffect("app"),
    uptimeRecordsEffect("apps"),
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
      if (!relay.enabled || !relayConnected(relay.id))
        return Effect.succeed(known)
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
            const url = route && routeUrl(route)
            return url ? [{ appId, relayId: relay.id, url }] : []
          })
        ),
        Effect.catch(() => Effect.succeed(known))
      )
    },
    { concurrency: 8 }
  )
  // Last, so an App that lost its routes to a move is known to be moving, and
  // a copy that was seen to be one.
  const { copies, sources } = yield* appsBeingCopiedEffect()
  const targets = found.flat().filter(({ appId }) => !copies.has(appId))
  const routed = new Set(targets.map(({ appId }) => appId))
  return {
    targets,
    // How an App that moves stood is its copy's next.
    unrouted: new Set(
      [...records.keys()].filter(
        (id) => !routed.has(id) && !copies.has(id) && !sources.has(id)
      )
    ),
  }
})

/**
 * A route's address, or null for one nobody can ask for. Its Relay names it,
 * and one bad address fails every check it's asked for or saved with.
 */
function routeUrl({
  hostname,
  path,
}: {
  readonly hostname: string
  readonly path: string | null
}): string | null {
  const url = uptimeCheckSchema.shape.url.safeParse(
    `https://${hostname}${path ?? ""}`
  )
  return url.success && hostname.length <= 253 ? url.data : null
}

/** The address to ask for, with the path someone chose. */
function checkedUrl(url: string, settings: UptimeSettings): string {
  return settings.path === null ? url : new URL(settings.path, url).href
}

/**
 * Asks one Relay about all of these. The rest isn't asked of one that fails to
 * answer, so a Relay that hangs holds up everyone's checks only once. It has
 * one say about each App it was asked about, and none about others.
 */
const askRelayEffect = (
  relay: PersistedRelay,
  asked: ReadonlyArray<UptimeCheck>
): Effect.Effect<ReadonlyArray<UptimeCheckResult>> => {
  const answers = new Map<string, UptimeCheckResult>()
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
        Effect.map(({ results }) => {
          const ids = new Set(some.map(({ id }) => id))
          for (const result of results)
            if (ids.has(result.id)) answers.set(result.id, result)
        })
      ),
    { concurrency: requestsAtOnce, discard: true }
  ).pipe(
    // The others still tell.
    Effect.ignore,
    Effect.map(() => [...answers.values()])
  )
}

interface UptimeMemory {
  readonly readAt: number
  readonly targets: ReadonlyArray<UptimeTarget>
  readonly unrouted: ReadonlySet<string>
}

/** Checks every App that's due, once. */
const checkDueEffect = Effect.fnUntraced(function* (
  memory: Ref.Ref<UptimeMemory>,
  hearthStartedAt: number
) {
  const startedAt = yield* Clock.currentTimeMillis
  const persisted = yield* listPersistedRelaysEffect()
  const relays = persisted.filter(({ enabled }) => enabled)
  if (
    startedAt - hearthStartedAt < relaysConnectWithinMs &&
    !relays.every(({ id }) => relayConnected(id))
  )
    return
  let { targets, readAt, unrouted } = yield* Ref.get(memory)
  if (startedAt - readAt >= readTargetsEveryMs) {
    ;({ targets, unrouted } = yield* readTargetsEffect(persisted))
    readAt = startedAt
    yield* Ref.set(memory, { readAt, targets, unrouted })
  }
  // Once it's known which Apps there are, so an App that opted out is never
  // asked, one that just moved included. The settings come before how Apps
  // stand, which saving them resets: saved in between, this asks what they
  // were, and the answer isn't kept.
  const monitors = yield* uptimeMonitorsEffect()
  const records = yield* uptimeRecordsEffect("apps")
  const settingsOf = (appId: string) =>
    monitors.get(appId)?.settings ?? uptimeDefaults
  const watched = targets.filter(({ appId }) => settingsOf(appId).enabled)
  const gone = [...records.keys()].filter(
    (appId) => unrouted.has(appId) || !settingsOf(appId).enabled
  )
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
  // A request takes as long as its slowest address, so those that may not answer
  // share theirs with each other.
  const likelyUp = ({ previous }: (typeof due)[number]) =>
    previous?.state === "up" && previous.failures === 0
  due.sort((left, right) => Number(likelyUp(right)) - Number(likelyUp(left)))
  if (!due.length) {
    if (gone.length) publishUptimeChange()
    return
  }

  // By Relay, since only an App's own can say that someone stopped it.
  const stopped = new Map(
    relays.map(({ id }) => [
      id,
      new Set(
        (relayInstanceHealth(id) ?? []).flatMap((instance) =>
          instance.type === "app" && instance.state === "stopped"
            ? [instance.id]
            : []
        )
      ),
    ])
  )
  const enabledIds = new Set(relays.map(({ id }) => id))
  const relayPaused = ({ target }: (typeof due)[number]) =>
    !enabledIds.has(target.relayId)
  // While its Relay is away, one that was stopped still is.
  const isPaused = (app: (typeof due)[number]) => {
    const { previous, target } = app
    return (
      relayPaused(app) ||
      stopped.get(target.relayId)?.has(target.appId) ||
      (previous?.state === "paused" &&
        previous.detail === null &&
        relayInstanceHealth(target.relayId) === null)
    )
  }

  const connected = relays.filter(({ id }) => relayConnected(id))
  const asked = new Map<string, Array<UptimeCheck>>()
  for (const app of due) {
    if (isPaused(app)) continue
    for (const { id } of chooseVantages(app.target, connected)) {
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

  let changed = gone.length > 0
  const found: Array<Parameters<typeof recordUptimeEffect>[0][number]> = []
  for (const app of due) {
    const { previous, target } = app
    const vantages = answers.get(target.appId) ?? []
    const { counts, standing } = isPaused(app)
      ? {
          counts: { down: 0, up: 0 },
          standing: pausedStanding(
            previous,
            startedAt,
            relayPaused(app) ? "Its Relay is paused" : null
          ),
        }
      : nextStanding(
          previous,
          judgeCheck(vantages),
          startedAt,
          settingsOf(target.appId).failures
        )
    changed ||= previous?.state !== standing.state
    found.push({
      ...standing,
      // From when it was asked, so a slow answer doesn't put off the next.
      checkedAt: startedAt,
      counts: { ...counts, latencyMs: standing.latencyMs },
      instanceId: target.appId,
      relayId: target.relayId,
      revision: monitors.get(target.appId)?.revision ?? 0,
      url: target.url,
      vantages,
    })
    yield* Metric.update(
      Metric.withAttributes(checks, { kind: "app", state: standing.state }),
      1
    )
  }
  yield* recordUptimeEffect(found)
  // Pages that are open refresh on their own as checks go by; only what
  // changed is worth waking them for.
  if (changed) publishUptimeChange()
})

/**
 * What Hearth sees of a Relay, or null while that says nothing: one that
 * replaces itself is expected to go away.
 */
function readRelay({ enabled, id }: PersistedRelay): RelayReading | null {
  if (!enabled) return { detail: null, state: "paused" }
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
        uptimeDefaults.intervalSeconds * 1000 - 2_500
      )
    )
      continue
    const { counts, standing } =
      reading.state === "paused"
        ? {
            counts: { down: 0, up: 0 },
            standing: pausedStanding(previous, now),
          }
        : nextStanding(previous, reading, now, uptimeDefaults.failures)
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
      url: "",
      vantages: [],
    })
    yield* Metric.update(
      Metric.withAttributes(checks, { kind: "relay", state: standing.state }),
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
      const memory = yield* Ref.make<UptimeMemory>({
        readAt: 0,
        targets: [],
        unrouted: new Set(),
      })
      const startedAt = yield* Clock.currentTimeMillis
      yield* keepChecking(checkDueEffect(memory, startedAt))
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

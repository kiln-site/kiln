import {
  relayProxyConfigurationSchema,
  relayUptimeCheckResultSchema,
  uptimeCheckSchema,
  uptimeChecksPerRequest,
  type UptimeCheck,
  type UptimeCheckResult,
} from "@workspace/contracts"
import { primaryWebRoute } from "@workspace/contracts/web-routes"
import { Clock, Effect, Metric, Ref } from "effect"

import { listAppRecordsEffect } from "@/effect/managed-apps"
import { loadPrimaryAddressesEffect } from "@/effect/primary-addresses"
import { promiseEffect } from "@/effect/promise"
import { kilnOwnedEffect } from "@/effect/relay-owners"
import {
  copiesBeingMadeEffect,
  forgetUptimeRecordsEffect,
  nobodysUptime,
  noDomain,
  notCovered,
  publishUptimeChange,
  recordUptimeEffect,
  uptimeMonitorsEffect,
  uptimeOwnersEffect,
  uptimeRecordsEffect,
  type UptimeRecord,
} from "@/effect/uptime"
import {
  relayConnected,
  relayInstanceHealth,
  relayReportsPaused,
  relayRpc,
} from "@/lib/relay-connection"
import {
  listPersistedRelaysEffect,
  type PersistedRelay,
} from "@/lib/relay-registry"
import {
  uptimeDefaults,
  uptimeTiming,
  type UptimeSettings,
  type UptimeVantage,
} from "@/lib/uptime"
import {
  chooseVantages,
  judgeCheck,
  nextStanding,
  pausedStanding,
  relaysConnectWithinMs,
  restingStanding,
  uptimeChecks,
} from "@/uptime/decisions"

const readTargetsEveryMs = 60_000
// Longer than a Relay gives an address to answer. It checks all of a request at
// once, so only one that hangs takes this long.
const requestTimeoutMs = 15_000
const requestsAtOnce = 4

/** An App with a public address, and where it was last known. */
interface UptimeTarget {
  readonly appId: string
  readonly relayId: string
  readonly url: string
}

/** Whether this Hearth paused it, or another it's paired with. */
const isRelayPaused = ({ enabled, id }: PersistedRelay) =>
  !enabled || relayReportsPaused(id)

/**
 * The Apps with a web route, and the primary one's address. A Relay that's
 * away or paused keeps those it had: whether its Apps can still be reached is
 * the question then. The copy a move is making has routes before its visitors,
 * and is left out until the move is over.
 */
const readTargetsEffect = Effect.fnUntraced(function* (
  relays: ReadonlyArray<PersistedRelay>
) {
  const [listed, primaries, records] = yield* Effect.all([
    listAppRecordsEffect(),
    loadPrimaryAddressesEffect("app"),
    uptimeRecordsEffect("apps"),
  ])
  // Read after the Apps: a copy's move is recorded before the copy is.
  const copies = yield* copiesBeingMadeEffect()
  const apps = listed.filter(({ appId }) => !copies.has(appId))
  const found = yield* Effect.forEach(
    relays,
    (relay) => {
      const own = apps.filter(({ relayId }) => relayId === relay.id)
      if (!own.length) return Effect.succeed([])
      const known = own.flatMap(({ appId }): Array<UptimeTarget> => {
        const record = records.get(appId)
        return record?.routed && record.relayId === relay.id
          ? [{ appId, relayId: relay.id, url: record.url }]
          : []
      })
      if (isRelayPaused(relay) || !relayConnected(relay.id))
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
  return { copies, targets: found.flat() }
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
  /** Left out of the targets, so nothing is known of their web routes. */
  readonly copies: ReadonlySet<string>
  readonly readAt: number
  readonly targets: ReadonlyArray<UptimeTarget>
}

/** Checks every App that's due. */
const checkDueEffect = Effect.fnUntraced(function* (
  memory: Ref.Ref<UptimeMemory>,
  hearthStartedAt: number
) {
  const startedAt = yield* Clock.currentTimeMillis
  const persisted = yield* listPersistedRelaysEffect()
  const relays = persisted.filter((relay) => !isRelayPaused(relay))
  if (
    startedAt - hearthStartedAt < relaysConnectWithinMs &&
    !relays.every(({ id }) => relayConnected(id))
  )
    return
  let { copies, readAt, targets } = yield* Ref.get(memory)
  const refreshed = startedAt - readAt >= readTargetsEveryMs
  if (refreshed) {
    ;({ copies, targets } = yield* readTargetsEffect(persisted))
    readAt = startedAt
    yield* Ref.set(memory, { copies, readAt, targets })
  }
  // Once it's known which Apps there are, so an App that opted out is never
  // asked, one that just moved included. The settings come before how Apps
  // stand, which saving them resets: saved in between, this asks what they
  // were, and the answer isn't kept.
  const monitors = yield* uptimeMonitorsEffect()
  // Each time, since they say whose Relays may be asked. After the settings,
  // which outlast a deleted App's record, so what's here that opted out is
  // known to have.
  const owners = yield* uptimeOwnersEffect()
  const kilnOwned = yield* kilnOwnedEffect()
  const records = yield* uptimeRecordsEffect("apps")
  const settingsOf = (appId: string) =>
    monitors.get(appId)?.settings ?? uptimeDefaults
  const ownerOf = (appId: string) => owners.get(appId) ?? nobodysUptime
  const timingOf = (appId: string) =>
    uptimeTiming(settingsOf(appId), ownerOf(appId).preferences)
  const watched = targets.filter(
    ({ appId }) => owners.has(appId) && settingsOf(appId).enabled
  )
  const optedOut = [...records.keys()].filter(
    (appId) => !settingsOf(appId).enabled
  )
  yield* forgetUptimeRecordsEffect(optedOut)
  // One without a web route isn't checked, but how it stood is kept: it may
  // only be moving, or get its domain back.
  const routed = new Set(targets.map(({ appId }) => appId))
  const unrouted = refreshed
    ? [...records.values()].filter(
        ({ instanceId, routed: was }) =>
          was &&
          !routed.has(instanceId) &&
          !copies.has(instanceId) &&
          owners.has(instanceId) &&
          settingsOf(instanceId).enabled
      )
    : []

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
  const runningIds = new Set(relays.map(({ id }) => id))
  const relayPaused = (target: UptimeTarget) => !runningIds.has(target.relayId)
  // While its Relay is away, one that was stopped still is.
  const isPaused = ({
    previous,
    target,
  }: {
    readonly previous: UptimeRecord | null
    readonly target: UptimeTarget
  }) =>
    relayPaused(target) ||
    stopped.get(target.relayId)?.has(target.appId) ||
    (previous?.state === "paused" &&
      previous.detail === null &&
      relayInstanceHealth(target.relayId) === null)

  const vantagesOf = (target: UptimeTarget) =>
    chooseVantages(target, ownerOf(target.appId), relays, {
      connected: ({ id }) => relayConnected(id),
      kilnOwned,
    })

  const due = watched.flatMap((target) => {
    const { intervalSeconds } = timingOf(target.appId)
    const url = checkedUrl(target.url, settingsOf(target.appId))
    const record = records.get(target.appId)
    // What another address did says nothing about this one.
    const previous = record?.url === target.url ? record : null
    // At once when it's no longer paused, or covered again, however long it is
    // between checks: resting counted as one. Otherwise a tick early rather
    // than one late.
    const isDue =
      !previous ||
      (previous.state === "paused" && !isPaused({ previous, target })) ||
      (previous.state === "uncovered" && vantagesOf(target) !== null) ||
      startedAt - previous.checkedAt >= intervalSeconds * 1000 - 2_500
    return isDue ? [{ previous, target, url }] : []
  })
  // A request takes as long as its slowest address, so those that may not answer
  // share theirs with each other.
  const likelyUp = ({ previous }: (typeof due)[number]) =>
    previous?.state === "up" && previous.failures === 0
  due.sort((left, right) => Number(likelyUp(right)) - Number(likelyUp(left)))

  const uncovered = new Set<string>()
  const asked = new Map<string, Array<UptimeCheck>>()
  for (const app of due) {
    if (isPaused(app)) continue
    const vantages = vantagesOf(app.target)
    if (vantages === null) uncovered.add(app.target.appId)
    for (const { id } of vantages ?? []) {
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
  yield* Effect.forEach(
    relays.filter(({ id }) => asked.has(id)),
    (relay) =>
      askRelayEffect(relay, asked.get(relay.id) ?? []).pipe(
        Effect.map((results) => {
          for (const { id, status: _status, ...result } of results) {
            const seen = answers.get(id) ?? []
            answers.set(id, seen)
            seen.push({ ...result, relayId: relay.id })
          }
        })
      ),
    { concurrency: "unbounded", discard: true }
  )

  const revisionOf = (appId: string) => monitors.get(appId)?.revision ?? 0
  let changed = optedOut.length > 0 || unrouted.length > 0
  const found: Array<Parameters<typeof recordUptimeEffect>[0][number]> =
    unrouted.map((record) => ({
      ...record,
      ...pausedStanding(record, startedAt, noDomain),
      checkedAt: startedAt,
      counts: { down: 0, latencyMs: null, up: 0 },
      revision: revisionOf(record.instanceId),
      routed: false,
      vantages: [],
    }))
  for (const app of due) {
    const { previous, target } = app
    const vantages = answers.get(target.appId) ?? []
    const { counts, standing } = isPaused(app)
      ? {
          counts: { down: 0, up: 0 },
          standing: pausedStanding(
            previous,
            startedAt,
            relayPaused(target) ? "Its Relay is paused" : null
          ),
        }
      : uncovered.has(target.appId)
        ? {
            counts: { down: 0, up: 0 },
            standing: restingStanding(
              "uncovered",
              previous,
              startedAt,
              notCovered
            ),
          }
        : nextStanding(
            previous,
            judgeCheck(vantages),
            startedAt,
            timingOf(target.appId).failures
          )
    changed ||= previous?.state !== standing.state
    found.push({
      ...standing,
      // From when it was asked, so a slow answer doesn't put off the next.
      checkedAt: startedAt,
      counts: { ...counts, latencyMs: standing.latencyMs },
      instanceId: target.appId,
      relayId: target.relayId,
      revision: revisionOf(target.appId),
      routed: true,
      url: target.url,
      vantages,
    })
    yield* Metric.update(
      Metric.withAttributes(uptimeChecks, {
        kind: "app",
        state: standing.state,
      }),
      1
    )
  }
  yield* recordUptimeEffect(found)
  // Pages that are open refresh on their own as checks go by; only what
  // changed is worth waking them for.
  if (changed) publishUptimeChange()
})

/** What checks the Apps that are due each time it's run. */
export const appChecksEffect = Effect.fnUntraced(function* () {
  const memory = yield* Ref.make<UptimeMemory>({
    copies: new Set(),
    readAt: 0,
    targets: [],
  })
  return checkDueEffect(memory, yield* Clock.currentTimeMillis)
})

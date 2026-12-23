import { createHash } from "node:crypto"

import {
  relayInstallationSchema,
  relayKilnWatchStatusSchema,
  relayKilnWatchTestResultSchema,
  type KilnOutageKind,
  type KilnWatch,
  type RelayKilnWatchHold,
  type RelayKilnWatchRead,
  type RelayKilnWatchStatus,
  type RelayKilnWatchTest,
  type RelayKilnWatchWrite,
} from "@workspace/contracts"
import { kilnWatchDeviceLimit } from "@workspace/contracts/kiln-watch"
import { Clock, Effect } from "effect"

import type { AlertSource } from "@/alerts/worker.server"
import { openAlertsEffect, recordPastAlertEffect } from "@/effect/alerts"
import { kilnInstallationId } from "@/effect/installation"
import { loadNotificationPreferencesEffect } from "@/effect/notification-preferences"
import { platformAdminIdsEffect } from "@/effect/notifications"
import { promiseEffect } from "@/effect/promise"
import {
  pushDevicesEffect,
  sealedPushLifetimeMs,
  sealPush,
  vapidKeysEffect,
  type PushSubscriptionInput,
  type VapidKeys,
} from "@/effect/push-notifications"
import { kilnOwnedEffect } from "@/effect/relay-owners"
import { forkAppEffect, forkAppWorker, runAppEffect } from "@/effect/runtime"
import type { AlertSubject } from "@/lib/alerts"
import { kilnPublicUrl } from "@/lib/environment"
import { kilnOutageTitles } from "@/lib/notification-text"
import { kilnOutageTag } from "@/lib/notifications"
import type { PersistedRelay } from "@/lib/relay-registry"
import { outsideOperation } from "@/operations/current"
import { exclusive, kilnWatchKey } from "@/operations/lanes"
import {
  operation,
  platformAdministrator,
  runOperation,
  runOperationPromise,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { requirePlatformAdministrator } from "@/server/platform-access.server"

// Hearth's side of Relays watching Kiln: it chooses which do, and leaves them
// the messages to send its administrators once it can't. Whatever they saw
// while it was away it records when it's back. See docs/kiln-watch.md.

const LOOK_EVERY = "30 seconds"
const REQUEST_TIMEOUT_MS = 10_000
/** Beside the Relay Hearth runs beside, which always watches. */
const OTHER_WATCHERS = 3
// Often enough that Hearth never leaves messages about to expire.
const RESEAL_AFTER_MS = 60 * 60_000
const FORGET_OUTAGE_MS = 7 * 24 * 60 * 60_000
// What a Relay said longer ago says nothing of now.
const STALE_ANSWER_MS = 2 * 60_000
// Hearth is stopping, and its Relays are one round trip away.
const HOLD_TIMEOUT_MS = 1_500

const alertUrl = "/monitoring/alerts?scope=kiln"

/** One Relay that watches Kiln, as the Settings page has it. */
export interface KilnWatcher {
  readonly addressKnown: boolean
  readonly besideHearth: boolean
  readonly id: string
  readonly name: string
  readonly problem: string | null
  readonly state: Exclude<RelayKilnWatchStatus["state"], "off"> | "failing"
}

export interface KilnWatchState {
  /** How many devices they'd tell. */
  readonly devices: number
  readonly watchers: ReadonlyArray<KilnWatcher>
}

/** What came of a test: the Relays that got a message to a device. */
export interface KilnWatchTested {
  readonly devices: number
  readonly failed: ReadonlyArray<string>
  readonly sent: ReadonlyArray<string>
}

interface Watcher {
  readonly besideHearth: boolean
  readonly relay: PersistedRelay
}

interface Answer {
  readonly at: number
  readonly status: RelayKilnWatchStatus
  readonly watcher: Watcher
}

// Process-wide, so a reloaded module neither starts a second worker nor
// sends every Relay its watch again.
const state = globalThis as typeof globalThis & {
  __kilnWatch?: {
    /** What the watchers last answered, by Relay. */
    answers: ReadonlyMap<string, Answer>
    /** Whether a Relay that may watch is disconnected or paused. */
    away: boolean
    /** How many watch now. */
    watching: number
    /** Those of another installation, as they said since they connected. */
    readonly foreign: Set<string>
    /** The outages among the answers that are dealt with, by their IDs. */
    recorded: ReadonlySet<string>
    /**
     * What each Relay last took, and when it was sealed. The basis is null
     * while it may have something else, but it watches as it did.
     */
    readonly sent: Map<
      string,
      {
        readonly basis: string | null
        readonly sealedAt: number
        readonly watches: boolean
      }
    >
    started: boolean
    /** Hearth is stopping: sending a watch again would end the hold. */
    stopping: boolean
  }
}
const shared = (state.__kilnWatch ??= {
  answers: new Map(),
  away: true,
  recorded: new Set(),
  foreign: new Set(),
  sent: new Map(),
  started: false,
  stopping: false,
  watching: 0,
})

const connections = () => promiseEffect(() => import("@/lib/relay-connection"))

// The connected Relays of this installation, and which of them watch: the one
// Hearth runs beside, and a few others that check uptime. Only those of
// whoever runs Kiln, since each is given a way to reach their devices.
const chooseWatchers = Effect.fnUntraced(function* () {
  const { relayConnected, relayConnectionPlatform, relayReportsPaused } =
    yield* connections()
  const { listPersistedRelaysEffect } = yield* promiseEffect(
    () => import("@/lib/relay-registry")
  )
  const kilnOwned = yield* kilnOwnedEffect()
  const eligible = (yield* listPersistedRelaysEffect()).filter(
    ({ enabled, id, role }) =>
      enabled && role === "full_access" && !shared.foreign.has(id)
  )
  const relays = eligible.filter(
    ({ id }) => relayConnected(id) && !relayReportsPaused(id)
  )
  const own = relays
    .filter(kilnOwned)
    .sort((one, other) => (one.id < other.id ? -1 : 1))
  const beside = own.filter(({ id }) => relayConnectionPlatform(id) !== null)
  const others = own.filter(
    (relay) => relay.uptimeChecks && !beside.includes(relay)
  )
  const watchers = [
    ...beside.map((relay): Watcher => ({ besideHearth: true, relay })),
    ...others
      .slice(0, OTHER_WATCHERS)
      .map((relay): Watcher => ({ besideHearth: false, relay })),
  ]
  const away = eligible.some(
    (relay) => kilnOwned(relay) && !relays.includes(relay)
  )
  return { away, relays, watchers }
})

// The devices of every administrator who wants to hear of it there.
const watchedDevices = Effect.fnUntraced(function* () {
  const admins = yield* platformAdminIdsEffect()
  const preferences = yield* loadNotificationPreferencesEffect(admins)
  const devices = yield* pushDevicesEffect(
    admins.filter((id) => {
      const choice = preferences.get(id)?.kinds["kiln.unreachable"]
      return choice?.inbox !== false && choice?.push !== false
    })
  )
  return devices.slice(0, kilnWatchDeviceLimit)
})

/** What Relays are to be told, short of sealing it, which they each cost. */
interface Plan {
  readonly basis: string
  readonly relay: PersistedRelay
  readonly watcher: Watcher | null
}

const plan = Effect.fnUntraced(function* () {
  const [{ away, relays, watchers }, devices] = yield* Effect.all([
    chooseWatchers(),
    watchedDevices(),
  ])
  shared.away = away
  shared.watching = watchers.length
  const vapid = devices.length > 0 ? yield* vapidKeysEffect() : null
  const url = kilnPublicUrl().origin
  const plans = relays.map((relay): Plan => {
    const watcher = watchers.find((each) => each.relay.id === relay.id) ?? null
    return {
      basis: createHash("sha256")
        .update(
          JSON.stringify(
            watcher && [
              watcher.besideHearth,
              relay.name,
              url,
              vapid?.publicKey,
              devices,
            ]
          )
        )
        .digest("base64"),
      relay,
      watcher,
    }
  })
  return { devices, plans, url, vapid }
})

type Planned = Effect.Success<ReturnType<typeof plan>>

const outdated = ({ plans }: Planned, now: number) =>
  plans.filter(({ basis, relay, watcher }) => {
    const last = shared.sent.get(relay.id)
    return (
      last?.basis !== basis ||
      (watcher !== null && now - last.sealedAt > RESEAL_AFTER_MS)
    )
  })

const seal = (
  device: PushSubscriptionInput,
  relay: PersistedRelay,
  url: string,
  vapid: VapidKeys
) => {
  const message = (kind: KilnOutageKind, body: string) =>
    sealPush(
      device,
      {
        body,
        state: "down",
        tag: kilnOutageTag,
        title: kilnOutageTitles[kind],
        url: alertUrl,
      },
      vapid
    )
  return {
    endpoint: device.endpoint,
    stopped: message("stopped", `Hearth stopped working on ${relay.name}.`),
    unreachable: message(
      "unreachable",
      `${relay.name} gets no answer from ${new URL(url).host}.`
    ),
  }
}

const send = Effect.fn("KilnWatch.send")(function* (
  { basis, relay, watcher }: Plan,
  { devices, url, vapid }: Planned
) {
  const { relayRpc } = yield* connections()
  // Only this installation's Relays are left messages in its name.
  const installationId = kilnInstallationId()
  const theirs = relayInstallationSchema.parse(
    yield* promiseEffect(() =>
      relayRpc(relay, "relay.installation.read", {}, REQUEST_TIMEOUT_MS)
    )
  )
  if (theirs.installationId !== installationId) {
    shared.foreign.add(relay.id)
    shared.sent.delete(relay.id)
    return
  }
  const sealedAt = yield* Clock.currentTimeMillis
  const watch: KilnWatch | null = watcher && {
    besideHearth: watcher.besideHearth,
    devices: vapid
      ? devices.map((device) => seal(device, relay, url, vapid))
      : [],
    expiresAt: sealedAt + sealedPushLifetimeMs,
    url,
  }
  // Hearth may have begun to stop meanwhile, and this would end the hold. The
  // Relay takes both in the order they're sent.
  if (shared.stopping) return
  // Its answer may be lost, so until it has answered there's no saying what
  // it has. It may watch by then, so a hold is for it too.
  shared.sent.set(relay.id, {
    basis: null,
    sealedAt,
    watches: watch !== null || shared.sent.get(relay.id)?.watches === true,
  })
  yield* promiseEffect(() =>
    relayRpc(
      relay,
      "relay.kiln-watch.write",
      { installationId, watch } satisfies RelayKilnWatchWrite,
      REQUEST_TIMEOUT_MS
    )
  )
  shared.sent.set(relay.id, { basis, sealedAt, watches: watch !== null })
})

const refresh = operation<void>()({
  name: "kiln-watch.refresh",
  doing: "Having Relays watch Kiln",
  locks: () => [exclusive(kilnWatchKey)],
  run: () =>
    Effect.gen(function* () {
      const planned = yield* plan()
      yield* Effect.forEach(
        outdated(planned, yield* Clock.currentTimeMillis),
        (each) =>
          send(each, planned).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("A Relay wasn't told to watch Kiln", {
                cause,
                relayId: each.relay.id,
              })
            )
          ),
        { concurrency: 4, discard: true }
      )
    }),
})

// An operation runs only when something is to be sent.
const refreshOutdated = Effect.fnUntraced(function* () {
  if (shared.stopping) return
  const planned = yield* Effect.withTracerEnabled(plan(), false)
  if (outdated(planned, yield* Clock.currentTimeMillis).length === 0) return
  yield* runOperation(refresh, undefined, { user: null })
})

// Has it told again at the next look, which also finds whose it is now.
function forgetSent(relayId: string) {
  const last = shared.sent.get(relayId)
  if (last) shared.sent.set(relayId, { ...last, basis: null })
}

/**
 * Has one Relay told again as it joins, without waiting for it: it may have
 * missed changes, or be another machine under the same name.
 */
export function offerKilnWatch(relayId: string): void {
  forgetSent(relayId)
  shared.foreign.delete(relayId)
  outsideOperation(() =>
    forkAppEffect(
      "kilnWatch.offer",
      refreshOutdated().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Relays weren't told to watch Kiln", cause)
        )
      )
    )
  )
}

const readStatus = Effect.fnUntraced(function* (relay: PersistedRelay) {
  const { relayRpc } = yield* connections()
  return relayKilnWatchStatusSchema.parse(
    yield* promiseEffect(() =>
      relayRpc(
        relay,
        "relay.kiln-watch.read",
        {
          installationId: kilnInstallationId(),
        } satisfies RelayKilnWatchRead,
        REQUEST_TIMEOUT_MS
      )
    )
  )
})

const readWatchers = Effect.fnUntraced(function* () {
  const { watchers } = yield* chooseWatchers()
  const answers = yield* Effect.forEach(
    watchers.filter(({ relay }) => shared.sent.get(relay.id)?.watches),
    (watcher) =>
      Effect.gen(function* () {
        const status = yield* readStatus(watcher.relay)
        const at = yield* Clock.currentTimeMillis
        return [[watcher.relay.id, { at, status, watcher }]] as const
      }).pipe(
        Effect.catch(() => {
          forgetSent(watcher.relay.id)
          return Effect.succeed([])
        })
      ),
    { concurrency: "unbounded" }
  )
  shared.answers = new Map(answers.flat())
})

const subjectOf = (
  { detail, kind }: NonNullable<RelayKilnWatchStatus["outage"]>,
  relay: PersistedRelay
): AlertSubject => ({
  detail,
  kind: "kiln.unreachable",
  seenBy: relay.name,
  state: kind,
})

// Whether enough Relays see an outage for it to be Kiln's. The Relay beside
// Hearth settles it alone if Hearth's container isn't working. Kiln's address
// is for those that know it to say, and as with uptime, one Relay's own network
// isn't Kiln's trouble. A tie is, since the Relay beside Hearth may reach an
// address nobody else can.
function agree(
  answers: ReadonlyArray<Answer>,
  states: ReadonlyArray<RelayKilnWatchStatus["state"]>
) {
  const sees = ({ status }: Answer) =>
    status.outage?.until === null && states.includes(status.state)
  if (
    answers.some((each) => sees(each) && each.status.outage?.kind === "stopped")
  )
    return true
  const tell = answers.filter(
    ({ status }) =>
      status.addressKnown &&
      ["down", "recovering", "watching"].includes(status.state)
  )
  const seen = tell.filter(sees)
  return seen.length > 0 && seen.length * 2 >= tell.length
}

/** Whether an outage goes on, or isn't over for long enough to say so. */
const outageStands = (answers: ReadonlyArray<Answer>) =>
  agree(answers, ["down", "recovering"])

/** Records the outages that were over before Hearth could open an alert. */
const recordOutages = Effect.fnUntraced(function* () {
  const answers = [...shared.answers.values()]
  const over = answers.flatMap(({ at, status, watcher }) => {
    const { outage } = status
    // Its times go by the Relay's own clock.
    return outage && outage.until !== null
      ? [{ ahead: status.at - at, at, outage, until: outage.until, watcher }]
      : []
  })
  // It keeps its newest one for good, so each is dealt with once.
  const recorded = new Set(
    over.flatMap(({ outage }) =>
      shared.recorded.has(outage.id) ? [outage.id] : []
    )
  )
  shared.recorded = recorded
  // Over for one Relay isn't over while the others still see it: it's the
  // alert's to say so then.
  if (outageStands(answers)) return
  for (const { ahead, at, outage, until, watcher } of over) {
    if (recorded.has(outage.id)) continue
    const resolvedAt = until - ahead
    if (at - resolvedAt <= FORGET_OUTAGE_MS) {
      yield* recordPastAlertEffect(subjectOf(outage, watcher.relay), {
        id: outage.id,
        openedAt: outage.since - ahead,
        resolvedAt,
      })
    }
    recorded.add(outage.id)
  }
})

/**
 * Kiln not working as its Relays see it, while Hearth does: its address, its
 * certificate or its proxy is what broke, so Hearth can still say so itself.
 */
export const unreachableKilnSource: AlertSource = {
  every: LOOK_EVERY,
  kinds: ["kiln.unreachable"],
  name: "Relays that watch Kiln",
  // Its Relays waited already. A Hearth that just came back lets them look
  // again first.
  patience: { opensAfterMs: 60_000, recoversAfterMs: 0 },
  read: Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const answers = [...shared.answers.values()].filter(
      ({ at }) => now - at < STALE_ANSWER_MS
    )
    const seen = answers.flatMap(({ at, status, watcher }) =>
      status.state === "down" && status.outage?.until === null
        ? [
            {
              // By Hearth's clock, not the Relay's.
              since: status.outage.since - (status.at - at),
              subject: subjectOf(status.outage, watcher.relay),
            },
          ]
        : []
    )
    // Only what its alert is of says who can tell that it's over.
    const working = answers.filter(({ status }) => status.state === "watching")
    const [open] =
      seen.length === 0 && working.length > 0
        ? (yield* openAlertsEffect(["kiln.unreachable"])).values()
        : []
    const over =
      working.some(({ status }) => status.addressKnown) ||
      (working.length > 0 &&
        open?.kind === "kiln.unreachable" &&
        open.state === "stopped")
    // Nobody is left who knows the address, as after it changed.
    const untold =
      !shared.away &&
      answers.length >= shared.watching &&
      answers.every(({ status }) => !status.addressKnown)
    // They share an alert, which is of the first to see it.
    const [first] = seen.sort((left, right) => left.since - right.since)
    return {
      conditions:
        first && agree(answers, ["down"])
          ? [{ ...first, key: "kiln.unreachable", news: true }]
          : [],
      outcome: () =>
        outageStands(answers)
          ? "unknown"
          : over
            ? "recovered"
            : untold
              ? "ended"
              : "unknown",
    }
  }),
}

/** Starts having Relays watch Kiln, while Hearth runs. */
export function startKilnWatch(): void {
  if (shared.started) return
  shared.started = true
  const step = <E, R>(what: string, effect: Effect.Effect<void, E, R>) =>
    effect.pipe(Effect.catchCause((cause) => Effect.logWarning(what, cause)))
  forkAppWorker(
    Effect.sleep(LOOK_EVERY).pipe(
      Effect.andThen(
        step("Relays weren't told to watch Kiln", refreshOutdated())
      ),
      Effect.andThen(
        step(
          "Could not ask Relays how Kiln looks",
          Effect.withTracerEnabled(readWatchers(), false)
        )
      ),
      Effect.andThen(
        step("Could not record an outage of Kiln", recordOutages())
      ),
      Effect.forever
    )
  )
}

/**
 * Tells the Relays that watch that Hearth is stopping, so an update or a
 * restart isn't an outage unless it doesn't come back. Best effort, and never
 * for long: Hearth stops either way.
 */
export async function holdKilnWatch(): Promise<void> {
  shared.stopping = true
  const watching = [...shared.sent].flatMap(([id, { watches }]) =>
    watches ? [id] : []
  )
  if (watching.length === 0) return
  await runAppEffect(
    "kilnWatch.hold",
    Effect.gen(function* () {
      const { relayConnected, relayRpc } = yield* connections()
      const { listPersistedRelaysEffect } = yield* promiseEffect(
        () => import("@/lib/relay-registry")
      )
      const installationId = kilnInstallationId()
      yield* Effect.forEach(
        (yield* listPersistedRelaysEffect()).filter(
          ({ id }) => watching.includes(id) && relayConnected(id)
        ),
        (relay) =>
          promiseEffect(() =>
            relayRpc(
              relay,
              "relay.kiln-watch.hold",
              { installationId } satisfies RelayKilnWatchHold,
              HOLD_TIMEOUT_MS
            )
          ).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true }
      )
    }).pipe(Effect.timeoutOption(HOLD_TIMEOUT_MS), Effect.ignore)
  )
}

/** Which Relays watch Kiln and how it looks, for a platform administrator. */
export async function kilnWatchState(): Promise<KilnWatchState> {
  await requirePlatformAdministrator()
  return runAppEffect(
    "kilnWatch.state",
    Effect.gen(function* () {
      const [{ watchers }, devices] = yield* Effect.all([
        chooseWatchers(),
        watchedDevices(),
      ])
      return {
        devices: devices.length,
        watchers: yield* Effect.forEach(
          watchers,
          ({ besideHearth, relay }) => {
            const base = { besideHearth, id: relay.id, name: relay.name }
            return readStatus(relay).pipe(
              Effect.map(({ addressKnown, problem, state }): KilnWatcher => ({
                ...base,
                addressKnown,
                problem,
                // It's told within half a minute of being chosen.
                state: state === "off" ? "waiting" : state,
              })),
              Effect.catch((cause) =>
                Effect.succeed<KilnWatcher>({
                  ...base,
                  addressKnown: false,
                  problem:
                    cause instanceof Error ? cause.message : "It didn't answer",
                  state: "failing",
                })
              )
            )
          },
          { concurrency: "unbounded" }
        ),
      }
    })
  )
}

const test = operation<void>()({
  name: "kiln-watch.test",
  doing: "Sending a test from the Relays that watch Kiln",
  authorize: ({ user }) => platformAdministrator(user),
  locks: () => [exclusive(kilnWatchKey)],
  run: ({ context: user, subject }) =>
    Effect.gen(function* () {
      const devices = yield* pushDevicesEffect([user.id])
      if (devices.length === 0) {
        return yield* Effect.fail(
          new Error(
            "Turn on push notifications on a device first, under Settings → Notifications"
          )
        )
      }
      const { relayRpc } = yield* connections()
      const { watchers } = yield* chooseWatchers()
      const vapid = yield* vapidKeysEffect()
      const results = yield* Effect.forEach(
        watchers.filter(({ relay }) => shared.sent.get(relay.id)?.watches),
        ({ relay }) =>
          promiseEffect(async () =>
            relayKilnWatchTestResultSchema.parse(
              await relayRpc(
                relay,
                "relay.kiln-watch.test",
                {
                  installationId: kilnInstallationId(),
                  pushes: devices.map((device) => ({
                    endpoint: device.endpoint,
                    ...sealPush(
                      device,
                      {
                        body: `${relay.name} can tell you when Kiln is down.`,
                        // Its own, so it doesn't replace a real one.
                        tag: "kiln-watch-test",
                        title: "This is a test",
                        url: "/kiln/settings",
                      },
                      vapid
                    ),
                  })),
                } satisfies RelayKilnWatchTest,
                30_000,
                subject
              )
            )
          ).pipe(
            Effect.map(({ delivered }) => delivered === devices.length),
            Effect.orElseSucceed(() => false),
            Effect.map((delivered) => ({ delivered, name: relay.name }))
          ),
        { concurrency: "unbounded" }
      )
      if (results.length === 0) {
        return yield* Effect.fail(new Error("No Relay watches Kiln yet"))
      }
      const named = (delivered: boolean) =>
        results.flatMap((result) =>
          result.delivered === delivered ? [result.name] : []
        )
      return {
        devices: devices.length,
        failed: named(false),
        sent: named(true),
      } satisfies KilnWatchTested as KilnWatchTested
    }),
})

/** Has every Relay that watches send a test to the administrator's devices. */
export async function testKilnWatch(): Promise<KilnWatchTested> {
  return runOperationPromise(test, undefined, {
    user: await requireEligibleResourceUser(),
  })
}

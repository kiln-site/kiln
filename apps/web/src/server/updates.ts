import { createServerFn, createServerOnlyFn } from "@tanstack/react-start"
import {
  relayIdSchema,
  type RelaySystemUpdate,
  updateWaitingPhase,
} from "@workspace/contracts"
import { Effect, Option } from "effect"
import { z } from "zod"

import {
  kilnReleaseManifestEffect,
  type PublicKilnRelease,
} from "@/effect/github-releases"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import {
  checkKilnReleasesEffect,
  latestKilnReleasesEffect,
  listKilnReleasesEffect,
  recordComponentVersionsEffect,
  releaseHistoryPageEffect,
  storedKilnReleasesEffect,
} from "@/effect/kiln-release-feed"
import { PermissionDeniedError, RelayUnavailableError } from "@/effect/errors"
import { platformAdminIdsEffect } from "@/effect/notifications"
import { attachRelayOwnersEffect } from "@/effect/relay-owners"
import { runAppEffect } from "@/effect/runtime"
import {
  grantsAllowPermission,
  isPlatformAdmin,
  listUserGrants,
  requireRelayPermission,
} from "@/lib/access-control"
import { grantHasPermission } from "@/lib/permissions"
import type { PersistedRelay } from "@/lib/relay-registry"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  channelReleases,
  compareLatestReleaseVersion,
  findKilnRelease,
  kilnImageChannel,
} from "@/lib/release-version"
import {
  systemUpdateRequest,
  validateUpdateManifest,
} from "@/lib/update-manifest"
import { exclusive, hearthKey, partKey, relayKey } from "@/operations/lanes"
import {
  operation,
  runOperationPromise,
  type OperationCaller,
  signedIn,
} from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import { authorizedRelay } from "@/server/relay-access"
import {
  endRelayWaitOperation,
  relayWorkWait,
} from "@/server/relay-work.server"

const componentSchema = z.enum(["hearth", "relay"])
const startUpdateTargetSchema = z.object({
  component: componentSchema,
  relayId: z.string().min(1).nullable(),
})
const startUpdatesSchema = z.object({
  // Without waiting for the Relays' deployments and restores.
  now: z.boolean().optional(),
  // Names the updates this request starts, so the browser can find them in
  // the Relays' snapshots if the reply is lost.
  requestId: z.uuid().optional(),
  targets: z.array(startUpdateTargetSchema).min(1),
  // The release the person confirmed. Hearth installs its latest release,
  // so it refuses when that's another one.
  version: z.string().min(1).max(191),
})
const releaseHistorySchema = z.object({
  cursor: z
    .object({
      publishedAt: z.number().int().nonnegative(),
      tag: z.string().min(1).max(191),
    })
    .nullable(),
})
// Updaters from before the Relays could be chosen send nothing, which reads
// them all; one may still be open while Hearth replaces itself.
const systemUpdatesSchema = z
  .object({
    // The Relays to read, or every one the user can update when null.
    relayIds: z.array(z.string().min(1)).max(500).nullable(),
  })
  .optional()
const updateStatusSchema = z.object({
  operationId: z.uuid(),
  relayId: z.string().min(1),
})
const systemInspectionSchema = z.object({
  component: componentSchema.nullable(),
  container: z.string().min(1),
  currentImage: z.string().min(1),
  currentVersion: z.string().nullable(),
  eligible: z.boolean(),
  installationId: z.string().nullable().optional().default(null),
  reason: z.string().nullable(),
  sameInstallation: z.boolean().optional().default(true),
})
const updateOperationSchema = z.object({
  component: componentSchema,
  error: z.string().nullable(),
  finishedAt: z.string().nullable(),
  id: z.uuid(),
  phase: z.string().optional(),
  previousImage: z.string(),
  requestedImage: z.string(),
  startedAt: z.string(),
  status: z.enum(["failed", "running", "succeeded"]),
  targetContainer: z.string(),
  version: z.string(),
})

const getContainerHostname = createServerOnlyFn(async () => {
  const { hostname } = await import("node:os")
  return hostname()
})

async function requireUpdateAccess() {
  return requireEligibleResourceUser()
}

/** The Relays a person may update, or every one when Hearth updates itself. */
async function updateRelaysForUser(
  user: Awaited<ReturnType<typeof requireEligibleResourceUser>> | null
): Promise<Array<PersistedRelay>> {
  const relays = (await listPersistedRelays()).filter((relay) => relay.enabled)
  if (!user || isPlatformAdmin(user)) return relays
  const grants = await listUserGrants(user.id)
  const allowed = new Set(
    grants.flatMap((grant) =>
      grant.resourceType === "relay" &&
      grantHasPermission(grant, "relay.update")
        ? [grant.relayId]
        : []
    )
  )
  return relays.filter((relay) => allowed.has(relay.id))
}

type RelayConnectionModule = typeof import("@/lib/relay-connection")

// How long the updater waits for one Relay's inspection, connecting
// included, before showing it unavailable.
const inspectTimeoutMs = 5_000

/**
 * What the Updates dialog shows at once, from what Hearth already knows:
 * each target's version and whether Hearth reaches it, against the releases
 * it already has. It asks no Relay (whether each target can be updated is
 * `getUpdateEligibility`) and never GitHub (see `getLatestKilnReleases`).
 */
export const getUpdateOverview = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireUpdateAccess()
    const platformAdmin = isPlatformAdmin(user)
    const [relays, connection] = await Promise.all([
      updateRelaysForUser(user),
      import("@/lib/relay-connection"),
    ])
    return runAppEffect(
      "Updates.overview",
      updateOverviewEffect({
        connection,
        platformAdmin,
        relays,
        userId: user.id,
      })
    )
  }
)

export type UpdateIndicator = "available" | "updating" | null

/**
 * What the sidebar's update button shows: `updating` while Hearth, for an
 * admin, or a Relay this person can update is being updated, else
 * `available` when Hearth or one of those Relays it's connected to runs a
 * release older than the newest Hearth knows. Like the overview it asks no
 * Relay and never GitHub.
 */
export const getUpdateIndicator = createServerFn({ method: "GET" }).handler(
  async (): Promise<UpdateIndicator> => {
    const user = await requireUpdateAccess()
    const platformAdmin = isPlatformAdmin(user)
    const [relays, connection] = await Promise.all([
      updateRelaysForUser(user),
      import("@/lib/relay-connection"),
    ])
    if (
      (platformAdmin && connection.isHearthUpdating()) ||
      relays.some((relay) => connection.isRelayUpdateStarted(relay.id))
    ) {
      return "updating"
    }
    const { releases } = await runAppEffect(
      "Updates.indicator",
      storedKilnReleasesEffect()
    )
    if (platformAdmin && hearthBehindLatest(releases)) return "available"
    // Only connected Relays: connecting and dropping are what's announced.
    const relayBehind = relays.some(
      (relay) =>
        connection.relayConnected(relay.id) &&
        compareLatestReleaseVersion(
          connection.relayConnectionNode(relay.id)?.version ??
            relay.nodeVersion,
          releases
        ) === 1
    )
    return relayBehind ? "available" : null
  }
)

const updateOverviewEffect = Effect.fnUntraced(function* ({
  connection,
  platformAdmin,
  relays,
  userId,
}: {
  connection: RelayConnectionModule
  platformAdmin: boolean
  relays: Array<PersistedRelay>
  userId: string
}) {
  const currentVersion = import.meta.env.VITE_KILN_VERSION
  // A Relay Hearth knows is away is shown offline; one it reaches, or is
  // still reaching, is asked whether it can update by the eligibility read.
  const relayRows = relays.map((relay) => {
    const state = connection.relayConnectionState(relay.id)
    const unreachable = state.status === "unreachable"
    return {
      currentVersion:
        connection.relayConnectionNode(relay.id)?.version ?? relay.nodeVersion,
      name: relay.name,
      reachable: !unreachable,
      reason: unreachable ? (state.lastError ?? "Relay is unreachable") : null,
      relayId: relay.id,
    }
  })
  yield* Effect.annotateCurrentSpan({
    "relay.count": relays.length,
    "relay.unreachable": relayRows.filter((relay) => !relay.reachable).length,
    "updates.platformAdmin": platformAdmin,
  })
  const [stored, [relaysWithOwners, adminIds], previousVersions] =
    yield* Effect.all(
      [
        storedKilnReleasesEffect(),
        // Admins can update Relays other people brought, so those name who
        // paired them. Relays an admin paired are the platform's own and
        // name nobody. Like the Relays page, only admins see email-derived
        // names.
        Effect.all(
          [
            attachRelayOwnersEffect(relays, platformAdmin),
            platformAdminIdsEffect(),
          ],
          { concurrency: "unbounded" }
        ),
        // The versions each component ran before, so the changelog can show
        // where it came from. Recording them is best effort.
        recordComponentVersionsEffect([
          ...(platformAdmin
            ? [{ key: "hearth", version: currentVersion }]
            : []),
          ...relayRows.map((relay) => ({
            key: `relay:${relay.relayId}`,
            version: relay.currentVersion,
          })),
        ]).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              "Could not record component versions",
              error
            ).pipe(Effect.as({} as Record<string, string>))
          )
        ),
      ],
      { concurrency: "unbounded" }
    )
  yield* Effect.annotateCurrentSpan("releases.count", stored.releases.length)
  const admins = new Set(adminIds)
  const owners = new Map(
    relaysWithOwners.map((relay) => [
      relay.id,
      {
        ownedByViewer: relay.createdBy === userId,
        ownerName:
          relay.createdBy && admins.has(relay.createdBy)
            ? null
            : relay.ownerName,
      },
    ])
  )

  return {
    canUpdateHearth: platformAdmin,
    currentVersion,
    // Relays wait until Hearth runs the latest release (see
    // `hearthBehindLatest`).
    relaysWaitForHearth: hearthBehindLatest(stored.releases),
    previousVersions,
    releases: stored.releases,
    // When Hearth last asked GitHub for releases.
    releasesCheckedAt: stored.checkedAt,
    relays: relayRows.map((relay) => ({
      ...relay,
      ownedByViewer: owners.get(relay.relayId)?.ownedByViewer ?? false,
      ownerName: owners.get(relay.relayId)?.ownerName ?? null,
    })),
  }
})

/**
 * Whether each target can be updated from Kiln, which only its Relay can
 * tell: it inspects the container. A Relay Hearth knows is away isn't asked.
 * Each answer that arrives within `eligibilityWaitMs` is returned, and the
 * rest are `pending`: the Updates dialog asks again for them, joining the
 * inspections still running, so one slow Relay holds back only its own row.
 */
export const getUpdateEligibility = createServerFn({ method: "GET" }).handler(
  async () => {
    const user = await requireUpdateAccess()
    const platformAdmin = isPlatformAdmin(user)
    const [relays, container, connection] = await Promise.all([
      updateRelaysForUser(user),
      platformAdmin ? getContainerHostname() : Promise.resolve(null),
      import("@/lib/relay-connection"),
    ])
    // How many inspections this read started; the rest it joined or reused.
    let started = 0
    const awaitShared = <A>(key: string, run: () => Promise<A>) =>
      awaitSharedAnswer(key, () => {
        started += 1
        return run()
      })
    return runAppEffect(
      "Updates.eligibility",
      Effect.gen(function* () {
        const [relayAnswers, hearth] = yield* Effect.all(
          [
            Effect.forEach(
              relays,
              (relay) => {
                const state = connection.relayConnectionState(relay.id)
                return awaitShared(
                  // A change of connection asks again rather than reusing
                  // what the Relay said before it.
                  `relay:${relay.id}:${state.status}:${state.updatedAt}`,
                  () =>
                    recoverPromise(
                      () =>
                        runAppEffect(
                          "Updates.inspectRelay",
                          inspectRelayTarget(relay, connection)
                        ),
                      () => ({
                        eligible: false,
                        reachable: false,
                        reason: "Relay update support is unavailable",
                        relayId: relay.id,
                      })
                    )
                ).pipe(
                  Effect.map(
                    Option.match({
                      onNone: () => ({
                        pending: true as const,
                        relayId: relay.id,
                      }),
                      onSome: (answer) => ({
                        ...answer,
                        pending: false as const,
                      }),
                    })
                  )
                )
              },
              { concurrency: "unbounded" }
            ),
            platformAdmin && container
              ? awaitShared(
                  // Asked again when any Relay that might be on Hearth's host
                  // connects or goes, rather than reusing what it found then.
                  `hearth:${container}:${relays
                    .map((relay) => {
                      const state = connection.relayConnectionState(relay.id)
                      return `${relay.id}@${state.status}@${state.updatedAt}`
                    })
                    .join(",")}`,
                  () =>
                    recoverPromise(
                      () =>
                        runAppEffect(
                          "Updates.findHearth",
                          findHearthTarget(relays, container, connection)
                        ),
                      () => null
                    )
                )
              : Effect.succeed(Option.some(null)),
          ],
          { concurrency: "unbounded" }
        )
        yield* Effect.annotateCurrentSpan({
          "relay.count": relays.length,
          "relay.pending": relayAnswers.filter((answer) => answer.pending)
            .length,
          "updates.hearth.pending": Option.isNone(hearth),
          "updates.inspections.started": started,
        })
        return {
          hearth: Option.getOrNull(hearth),
          hearthPending: Option.isNone(hearth),
          relays: relayAnswers,
        }
      })
    )
  }
)

// How long an eligibility read waits for each answer before calling it
// pending, and how long an answer is kept once it arrives, so the read
// asking again for the pending ones doesn't inspect the rest again.
const eligibilityWaitMs = 1_000
const answerKeepMs = 10_000
const sharedAnswers = new Map<
  string,
  { answer: Promise<unknown>; settledAt: number | null }
>()

// The answer for `key`, shared with the reads asking meanwhile, or None if
// it doesn't arrive within `eligibilityWaitMs`; it keeps running for the
// next read. `run` must not reject.
function awaitSharedAnswer<A>(key: string, run: () => Promise<A>) {
  return Effect.suspend(() => {
    const now = Date.now()
    for (const [entryKey, entry] of sharedAnswers) {
      if (entry.settledAt !== null && now - entry.settledAt >= answerKeepMs) {
        sharedAnswers.delete(entryKey)
      }
    }
    let entry = sharedAnswers.get(key)
    if (!entry) {
      const created = { answer: run(), settledAt: null as number | null }
      void created.answer.then(() => {
        created.settledAt = Date.now()
      })
      sharedAnswers.set(key, created)
      entry = created
    }
    const answer = entry.answer as Promise<A>
    return Effect.promise(() => answer).pipe(
      Effect.timeoutOption(eligibilityWaitMs)
    )
  })
}

export type UpdateEligibility = Awaited<ReturnType<typeof getUpdateEligibility>>

// Asks a Relay about its own container. One Hearth knows is away is shown
// unavailable at once: it reconnects by itself, and asking would only wait
// out the connection attempt.
const inspectRelayTarget = Effect.fnUntraced(function* (
  relay: PersistedRelay,
  connection: RelayConnectionModule
) {
  const state = connection.relayConnectionState(relay.id)
  yield* Effect.annotateCurrentSpan({
    "relay.connection": state.status,
    "relay.id": relay.id,
  })
  const unavailable = (reason: string) => ({
    eligible: false,
    reachable: false,
    reason,
    relayId: relay.id,
  })
  if (state.status === "unreachable") {
    return unavailable(state.lastError ?? "Relay is unreachable")
  }
  return yield* inspectSystem(relay, {}, connection).pipe(
    Effect.map((inspection) => ({
      eligible: inspection.eligible,
      reachable: true,
      reason: inspection.reason,
      relayId: relay.id,
    })),
    Effect.catch((cause) =>
      Effect.succeed(
        unavailable(
          cause instanceof Error
            ? cause.message
            : "Relay update support is unavailable"
        )
      )
    )
  )
})

// The Relay last found on Hearth's Docker host, asked first next time while
// Hearth is connected to it, so finding Hearth's container usually takes
// one request rather than one per Relay.
let hearthRelayId: string | null = null

// Finds the Relay that can update Hearth: only one on its Docker host sees
// its container.
const findHearthTarget = Effect.fnUntraced(function* (
  relays: ReadonlyArray<PersistedRelay>,
  container: string,
  connection: RelayConnectionModule
) {
  const inspectOn = (relay: PersistedRelay) =>
    inspectSystem(relay, { container }, connection).pipe(
      Effect.map((inspection) =>
        inspection.component === "hearth" && inspection.sameInstallation
          ? {
              container: inspection.container,
              currentImage: inspection.currentImage,
              currentVersion: inspection.currentVersion,
              eligible: inspection.eligible,
              reason: inspection.reason,
              relayId: relay.id,
              relayName: relay.name,
            }
          : null
      ),
      // A remote Relay cannot see Hearth's container and is skipped.
      Effect.catch(() => Effect.succeed(null))
    )
  // Only while connected, so a remembered Relay that went quiet doesn't
  // delay asking the others.
  const remembered = relays.find(
    (relay) =>
      relay.id === hearthRelayId &&
      connection.relayConnectionState(relay.id).status === "authenticated"
  )
  if (remembered) {
    const target = yield* inspectOn(remembered)
    yield* Effect.annotateCurrentSpan("updates.hearth.remembered", true)
    if (target) return target
  }
  const candidates = relays.filter(
    (relay) =>
      relay !== remembered &&
      connection.relayConnectionState(relay.id).status !== "unreachable"
  )
  yield* Effect.annotateCurrentSpan("updates.hearth.asked", candidates.length)
  // The first Relay that sees Hearth's container answers; the others are
  // stopped rather than waited for.
  const target =
    candidates.length === 0
      ? null
      : yield* Effect.raceAll(
          candidates.map((relay) =>
            inspectOn(relay).pipe(
              Effect.flatMap((found) =>
                found
                  ? Effect.succeed(found)
                  : Effect.fail("elsewhere" as const)
              )
            )
          )
        ).pipe(Effect.catch(() => Effect.succeed(null)))
  hearthRelayId = target?.relayId ?? null
  return target
})

// Unattended updates check the whole installation before replacing anything.
// An unreachable or externally managed outdated Relay should surface in the
// schedule run instead of leaving a partially upgraded installation. They
// stay on the channel Kiln follows: the tag of Hearth's container, or with
// that out of sight or pinned, the tag every updatable Relay shares.
export const inspectKilnForUpdate = createServerOnlyFn(
  async (
    // Null when Kiln's own Update Kiln automation asks.
    user: Awaited<ReturnType<typeof requireEligibleResourceUser>> | null,
    feed: ReadonlyArray<PublicKilnRelease>
  ) => {
    if (user && !isPlatformAdmin(user))
      throw new Error("Only a platform administrator can update Kiln")
    const [relays, connection, hostname] = await Promise.all([
      updateRelaysForUser(user),
      import("@/lib/relay-connection"),
      getContainerHostname(),
    ])
    const [hearth, inspections] = await runAppEffect(
      "Updates.inspectKiln",
      Effect.all(
        [
          findHearthTarget(relays, hostname, connection),
          Effect.forEach(
            relays,
            (relay) =>
              inspectSystem(relay, {}, connection).pipe(
                Effect.map((inspection) => ({ inspection, relay }))
              ),
            { concurrency: 8 }
          ),
        ],
        { concurrency: 2 }
      )
    )
    const hearthChannel = hearth && kilnImageChannel(hearth.currentImage)
    const channels = new Set(
      hearthChannel
        ? [hearthChannel]
        : inspections.flatMap(({ inspection }) =>
            inspection.component === "relay" && inspection.eligible
              ? [kilnImageChannel(inspection.currentImage)]
              : []
          )
    )
    const [channel] = channels
    if (channels.size !== 1 || !channel) {
      throw new Error(
        "Can't tell whether Kiln follows stable or nightly releases: run Hearth from :latest or :latest-nightly, or every Relay from the same one"
      )
    }
    const listed = channelReleases(channel, feed)
    const [newest] = listed
    // No release on its channel, so nothing to install.
    if (!newest) return { batches: [], manifest: null, releases: listed }
    const versionOf = ({ inspection, relay }: (typeof inspections)[number]) =>
      connection.relayConnectionNode(relay.id)?.version ??
      inspection.currentVersion
    const behind =
      hearthBehindLatest(listed) ||
      inspections.some(
        (found) => compareLatestReleaseVersion(versionOf(found), listed) !== 0
      )
    if (!behind) return { batches: [], manifest: null, releases: listed }
    // A promoted stable runs the nightly version it was built as, which its
    // manifest names, so what already runs that build is current too.
    const manifest = await runAppEffect(
      "Updates.manifest",
      kilnReleaseManifestEffect(newest.tag)
    )
    validateUpdateManifest(manifest, newest.version, "relay")
    const releases =
      manifest.imageVersion === undefined
        ? listed
        : [
            {
              ...newest,
              aliases: [...newest.aliases, manifest.imageVersion],
            },
            ...listed.slice(1),
          ]
    const updateHearth = hearthBehindLatest(releases)
    if (updateHearth && !hearth?.eligible) {
      throw new Error(
        hearth?.reason ??
          "Hearth updates require a paired Relay on the same Docker host"
      )
    }
    const batches: Array<{
      relayId: string
      targets: Array<{
        component: "hearth" | "relay"
        targetContainer: string
      }>
    }> = []
    const refused: Array<string> = []
    for (const found of inspections) {
      const { inspection, relay } = found
      const comparison = compareLatestReleaseVersion(versionOf(found), releases)
      const targets: (typeof batches)[number]["targets"] = []
      if (updateHearth && hearth?.relayId === relay.id) {
        targets.push({ component: "hearth", targetContainer: hearth.container })
      }
      if (comparison !== 0) {
        if (
          comparison !== 1 ||
          inspection.component !== "relay" ||
          !inspection.eligible
        ) {
          refused.push(
            `${relay.name}: ${inspection.reason ?? "Cannot verify an upgrade to this release"}`
          )
          continue
        }
        targets.push({
          component: "relay",
          targetContainer: inspection.container,
        })
      }
      if (targets.length === 0) continue
      // Inspecting needs only reading. Check updating is allowed before
      // anything is replaced, or Hearth could update and a Relay refuse.
      if (
        relay.role !== "full_access" &&
        !relay.actions.includes("relay.update")
      ) {
        refused.push(
          `${relay.name}: Hearth isn't allowed to update it. Give Hearth's pairing the relay.update action`
        )
        continue
      }
      batches.push({ relayId: relay.id, targets })
    }
    if (refused.length > 0) throw new Error(refused.join("; "))
    return { batches, manifest, releases }
  }
)

// The timeout covers connecting as well as the request, which the request's
// own timeout doesn't.
function inspectSystem(
  relay: PersistedRelay,
  payload: { container?: string },
  connection: RelayConnectionModule
) {
  return Effect.tryPromise({
    try: (signal) =>
      connection.relayRpc(
        relay,
        "relay.system.inspect",
        payload,
        inspectTimeoutMs,
        undefined,
        signal
      ),
    catch: (cause) => cause,
  }).pipe(
    Effect.timeoutOrElse({
      duration: inspectTimeoutMs,
      orElse: () => Effect.fail(new Error("The Relay didn't answer in time")),
    }),
    Effect.map((result) => systemInspectionSchema.parse(result))
  )
}

/**
 * The newest releases, after asking GitHub for newer ones when Hearth's last
 * check is a few minutes old. The Updates dialog shows the releases it
 * already has meanwhile, and only the newest version and its changes wait
 * on this.
 */
export const getLatestKilnReleases = createServerFn({ method: "GET" }).handler(
  async () => {
    await requireUpdateAccess()
    const latest = await runAppEffect(
      "Updates.latestReleases",
      latestKilnReleasesEffect()
    )
    return {
      checkedAt: latest.checkedAt,
      failed: latest.failed,
      relaysWaitForHearth: hearthBehindLatest(latest.releases),
      releases: latest.releases,
    }
  }
)

export type LatestKilnReleases = Awaited<
  ReturnType<typeof getLatestKilnReleases>
>

/**
 * Asks GitHub for new Kiln releases now, for the updater's check button,
 * rather than waiting for Hearth's next check. `failed` says GitHub couldn't
 * be asked and the releases Hearth had are still shown.
 */
// It changes nothing a lane orders: the release feed is a cache Hearth's
// pages read too, and shares one GitHub request among those asking at once,
// and each release is announced once however many checks find it.
const checkReleases = operation<void>()({
  name: "updates.checkReleases",
  doing: "Checking for Kiln releases",
  // Checks spend Hearth's GitHub requests, so only those who can update
  // something may ask for one. Kiln's own automation checks as Hearth.
  authorize: ({ user }) =>
    promiseEffect(async () => {
      if (
        user &&
        !isPlatformAdmin(user) &&
        (await updateRelaysForUser(user)).length === 0
      ) {
        throw PermissionDeniedError.make({
          message: "You don't have permission to update Kiln",
        })
      }
      return user
    }),
  locks: () => [],
  run: ({ context: user }) =>
    promiseEffect(async () => {
      const checked = await runAppEffect(
        "updates.check-releases",
        checkKilnReleasesEffect()
      )
      // The admin who checked sees what it found; the others hear of it now.
      // When Kiln checks for itself, every administrator hears of it.
      if (!checked.failed && (user === null || isPlatformAdmin(user))) {
        const { notifyLatestKilnReleaseEffect } =
          await import("@/lib/kiln-update-notifications")
        await runAppEffect(
          "updates.check-releases.notify",
          notifyLatestKilnReleaseEffect(
            import.meta.env.VITE_KILN_VERSION,
            user?.id ?? null
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not announce Kiln releases", cause)
            )
          )
        )
      }
      return checked
    }),
  // Kiln's own checks show in its automation's history, not Activity.
  audit: ({ user }) => (user ? { id: "releases", kind: "platform" } : null),
})

export const runReleaseCheck = createServerOnlyFn((caller: OperationCaller) =>
  runOperationPromise(checkReleases, undefined, caller)
)

export const checkForKilnReleases = createServerFn({ method: "POST" }).handler(
  async () => runReleaseCheck({ user: await requireUpdateAccess() })
)

// The release this Relay runs, by name, and for those who can update it the
// newest release when it's newer, by the Updates dialog's rule. Either is
// null when unknown, as for development builds.
export const getRelayRelease = createServerFn({ method: "GET" })
  .validator(z.object({ relayId: relayIdSchema }))
  .handler(async ({ data }) => {
    const { relay, user } = await authorizedRelay(data.relayId, "relay.read")
    const [{ relayConnectionNode }, grants, releases] = await Promise.all([
      import("@/lib/relay-connection"),
      isPlatformAdmin(user) ? null : listUserGrants(user.id, relay.id),
      runAppEffect("updates.relay-release", listKilnReleasesEffect()),
    ])
    const version = relayConnectionNode(relay.id)?.version ?? relay.nodeVersion
    const current = findKilnRelease(releases, version)
    const latest = releases[0]
    const canUpdate =
      grants === null ||
      grantsAllowPermission(grants, "relay.update", { relayId: relay.id })
    return {
      current: current ? { name: current.name, url: current.url } : null,
      update:
        canUpdate &&
        latest &&
        compareLatestReleaseVersion(version, releases) === 1
          ? { name: latest.name, url: latest.url, version: latest.version }
          : null,
    }
  })

export const getReleaseHistory = createServerFn({ method: "GET" })
  .validator(releaseHistorySchema)
  .handler(async ({ data }) => {
    await requireUpdateAccess()
    return runAppEffect(
      "updates.release-history",
      releaseHistoryPageEffect(data.cursor, releaseHistoryPageSize)
    )
  })

const releaseHistoryPageSize = 60

// Hands one Relay its updates, holding its process, as restarting it does,
// and Hearth itself when it's among them. The Relay runs them from there and
// refuses another meanwhile, so the next Relay's needn't wait on this one.
const handOverUpdates = operation<{
  readonly components: ReadonlyArray<"hearth" | "relay">
  readonly relay: PersistedRelay
  readonly request: Record<string, unknown>
}>()({
  name: "updates.start",
  doing: "Updating Kiln",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.filterOrFail(
        (person) =>
          isPlatformAdmin(person) || !input.components.includes("hearth"),
        () => new Error("Only a platform administrator can update Hearth")
      ),
      Effect.tap((person) =>
        promiseEffect(() =>
          requireRelayPermission({
            user: person,
            relayId: input.relay.id,
            permission: "relay.update",
          })
        )
      )
    ),
  // The Relay's process even for Hearth's update alone: the Relay runs
  // it, so it mustn't restart or go meanwhile.
  locks: ({ input }) => [
    exclusive(partKey(relayKey(input.relay.id), "process")),
    ...(input.components.includes("hearth") ? [exclusive(hearthKey)] : []),
  ],
  run: ({ context: user, input, subject }) =>
    Effect.gen(function* () {
      // The Hearth that starts next shouldn't tell this admin about the
      // update they started.
      if (input.components.includes("hearth")) {
        const { recordHearthUpdateRequestEffect } = yield* promiseEffect(
          () => import("@/lib/kiln-update-notifications")
        )
        yield* recordHearthUpdateRequestEffect(user.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not record who updated Hearth", cause)
          )
        )
      }
      // This Hearth may be replaced before every Relay answers. Each Relay
      // still finishes what it accepted and reports it, named by the
      // request, in its snapshot, which the browser reads back
      // (getSystemUpdates).
      return yield* promiseEffect(async () => {
        const { relayRpc } = await import("@/lib/relay-connection")
        return relayRpc(
          input.relay,
          "relay.update.apply",
          input.request,
          15 * 60_000,
          subject
        )
      }).pipe(
        Effect.flatMap((response) =>
          Effect.try({
            try: () => parseUpdateOperations(response),
            catch: (cause) => cause,
          })
        ),
        Effect.mapError(
          (cause) =>
            new UpdateApplyError(
              errorMessage(cause),
              !relayAnsweredRequest(cause)
            )
        )
      )
    }),
  audit: ({ input }) => ({
    id: input.relay.id,
    kind: "relay",
    relayId: input.relay.id,
  }),
})

/**
 * The updates asked for, when their Relay already waits to begin them, as
 * ones a schedule or someone else started. Asking again joins them, since the
 * Relay refuses a second.
 */
function waitingUpdates(
  reported: ReadonlyArray<RelaySystemUpdate> | null,
  targets: ReadonlyArray<{ readonly component: "hearth" | "relay" }>,
  version: string
): ReadonlyArray<RelaySystemUpdate> | null {
  const waiting = targets.flatMap(
    ({ component }) =>
      reported?.find(
        (update) =>
          update.component === component &&
          update.status === "running" &&
          update.phase === updateWaitingPhase &&
          update.version === version
      ) ?? []
  )
  return waiting.length === targets.length ? waiting : null
}

export const startSystemUpdates = createServerFn({ method: "POST" })
  .validator(startUpdatesSchema)
  .handler(async ({ data }) => {
    const user = await requireUpdateAccess()
    if (
      !isPlatformAdmin(user) &&
      data.targets.some((target) => target.component === "hearth")
    ) {
      throw new Error("Only a platform administrator can update Hearth")
    }
    const releases = await runAppEffect(
      "updates.latest-release",
      listKilnReleasesEffect()
    )
    const latestRelease = releases[0]
    if (!latestRelease) {
      throw new Error("No public Kiln release is available to install")
    }
    if (latestRelease.version !== data.version) {
      return {
        failures: data.targets.map((target) => ({
          component: target.component,
          message: `${latestRelease.name} is now the latest release. Review it, then update again.`,
          outcomeUnknown: false,
          relayId: target.relayId,
        })),
        started: [],
      }
    }
    const [
      manifest,
      relays,
      { relayRpc, relaySystemUpdates },
      hearthContainer,
    ] = await Promise.all([
      runAppEffect(
        "updates.manifest",
        kilnReleaseManifestEffect(latestRelease.tag)
      ),
      updateRelaysForUser(user),
      import("@/lib/relay-connection"),
      data.targets.some(({ component }) => component === "hearth")
        ? getContainerHostname()
        : Promise.resolve(null),
    ])
    const prepared = await Effect.runPromise(
      Effect.forEach(
        data.targets,
        (requested) =>
          Effect.tryPromise({
            try: async () => {
              validateUpdateManifest(
                manifest,
                latestRelease.version,
                requested.component
              )
              // Hearth's update runs on the Relay the browser was shown, so
              // that's the one it looks for the update on if the reply is
              // lost. The inspection below checks it can update Hearth.
              const relay =
                requested.component === "relay" || requested.relayId
                  ? await selectedRelay(relays, requested.relayId)
                  : await coLocatedRelay(
                      relays,
                      hearthContainer ?? "",
                      relayRpc
                    )
              const inspection = systemInspectionSchema.parse(
                await relayRpc(
                  relay,
                  "relay.system.inspect",
                  requested.component === "relay"
                    ? {}
                    : { container: hearthContainer },
                  15_000
                )
              )
              if (
                inspection.component !== requested.component ||
                !inspection.eligible
              ) {
                throw new Error(
                  inspection.reason ??
                    `This ${requested.component} container cannot be updated`
                )
              }
              return {
                component: requested.component,
                relay,
                targetContainer: inspection.container,
              }
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.match({
              onFailure: (cause) => ({
                failure: {
                  component: requested.component,
                  message: errorMessage(cause),
                  outcomeUnknown: false,
                  relayId: requested.relayId,
                },
              }),
              onSuccess: (target) => ({ target }),
            })
          ),
        { concurrency: "unbounded" }
      )
    )
    // A Relay updates to the release Hearth runs, so Hearth goes first. The
    // Relay that updates Hearth may go along with it: its updater replaces
    // Hearth first and keeps its own version if that fails.
    const hearthRelayId = prepared.flatMap((result) =>
      "target" in result && result.target.component === "hearth"
        ? [result.target.relay.id]
        : []
    )[0]
    const gated = hearthBehindLatest(releases)
      ? prepared.map((result) =>
          "target" in result &&
          result.target.component === "relay" &&
          result.target.relay.id !== hearthRelayId
            ? {
                failure: {
                  component: "relay" as const,
                  message:
                    "Update the Panel first. Relays update to the version it runs.",
                  outcomeUnknown: false,
                  relayId: result.target.relay.id,
                },
              }
            : result
        )
      : prepared
    const failures = gated.flatMap((result) =>
      "failure" in result ? [result.failure] : []
    )
    const groups = new Map<
      string,
      {
        relay: PersistedRelay
        targets: Array<{
          component: "hearth" | "relay"
          targetContainer: string
        }>
      }
    >()
    for (const result of gated) {
      if (!("target" in result)) continue
      const group = groups.get(result.target.relay.id) ?? {
        relay: result.target.relay,
        targets: [],
      }
      group.targets.push({
        component: result.target.component,
        targetContainer: result.target.targetContainer,
      })
      groups.set(result.target.relay.id, group)
    }

    const batchResults = await Effect.runPromise(
      Effect.forEach(
        groups.values(),
        (group) =>
          Effect.tryPromise({
            try: async () => {
              const waiting = waitingUpdates(
                relaySystemUpdates(group.relay.id),
                group.targets,
                latestRelease.version
              )
              if (waiting) {
                if (data.now) {
                  await runOperationPromise(
                    endRelayWaitOperation,
                    { before: "update", relayId: group.relay.id },
                    { user }
                  )
                }
                return { group, operations: waiting }
              }
              const operations = await runOperationPromise(
                handOverUpdates,
                {
                  components: group.targets.map(({ component }) => component),
                  relay: group.relay,
                  request: systemUpdateRequest(manifest, group.targets, {
                    requestId: data.requestId,
                    waitMs: data.now ? 0 : await relayWorkWait(group.relay.id),
                  }),
                },
                { user }
              )
              return { group, operations }
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.match({
              onFailure: (cause) => ({
                failures: group.targets.map((target) => ({
                  component: target.component,
                  message: errorMessage(cause),
                  // The Relay may have started it; its snapshot will say.
                  outcomeUnknown:
                    cause instanceof UpdateApplyError && cause.outcomeUnknown,
                  relayId: target.component === "relay" ? group.relay.id : null,
                })),
                started: [],
              }),
              onSuccess: ({ group: successfulGroup, operations }) => ({
                failures: [],
                started: operations.map((operation) => ({
                  operation,
                  relayId: successfulGroup.relay.id,
                })),
              }),
            })
          ),
        { concurrency: "unbounded" }
      )
    )
    return {
      failures: [
        ...failures,
        ...batchResults.flatMap((result) => result.failures),
      ],
      started: batchResults.flatMap((result) => result.started),
    }
  })

export const getSystemUpdateStatus = createServerFn({ method: "GET" })
  .validator(updateStatusSchema)
  .handler(async ({ data }) => {
    const user = await requireUpdateAccess()
    const [relays, { relayRpc }] = await Promise.all([
      updateRelaysForUser(user),
      import("@/lib/relay-connection"),
    ])
    const relay = await selectedRelay(relays, data.relayId)
    const result = await relayRpc(
      relay,
      "relay.update.status",
      { operationId: data.operationId },
      15_000
    )
    if (result === null) return null
    const operation = updateOperationSchema.parse(result)
    return operation.component === "hearth" && !isPlatformAdmin(user)
      ? null
      : operation
  })

/**
 * The updates each Relay the user can update reported, running or finished;
 * Hearth's own only for platform administrators. `state` says whether they
 * are current (see `relayUpdateReportState`). The browser follows its
 * updates through them, so a Relay or Hearth that's away while it replaces
 * itself is waited for rather than failed, and finds the ones started by a
 * reply it lost or in another tab.
 */
export const getSystemUpdates = createServerFn({ method: "GET" })
  .validator(systemUpdatesSchema)
  .handler(async ({ data }) => {
    const user = await requireUpdateAccess()
    const platformAdmin = isPlatformAdmin(user)
    const [relays, { relayRpc, relaySystemUpdates, relayUpdateReportState }] =
      await Promise.all([
        updateRelaysForUser(user),
        import("@/lib/relay-connection"),
      ])
    const requested = data?.relayIds ? new Set(data.relayIds) : null
    const read = requested
      ? relays.filter((relay) => requested.has(relay.id))
      : relays
    // A Relay this process hasn't heard from yet is connected to now, so
    // its snapshot arrives. One that's away fails here and is reported as
    // unavailable.
    await Promise.allSettled(
      read.flatMap((relay) =>
        relayUpdateReportState(relay.id) === "unavailable"
          ? [relayRpc(relay, "relay.snapshot", {}, 5_000)]
          : []
      )
    )
    return read.map((relay) => ({
      name: relay.name,
      relayId: relay.id,
      state: relayUpdateReportState(relay.id),
      updates:
        relaySystemUpdates(relay.id)?.filter(
          (update) => platformAdmin || update.component === "relay"
        ) ?? [],
    }))
  })

export type SystemUpdateReports = Awaited<ReturnType<typeof getSystemUpdates>>

class UpdateApplyError extends Error {
  constructor(
    message: string,
    readonly outcomeUnknown: boolean
  ) {
    super(message)
  }
}

// The Relay answered with an error, so it didn't start the update. A lost
// connection or a timeout leaves that unknown.
function relayAnsweredRequest(cause: unknown): boolean {
  return (
    cause instanceof RelayUnavailableError &&
    cause.code !== undefined &&
    cause.code !== "request_cancelled"
  )
}

async function selectedRelay(
  relays: Array<PersistedRelay>,
  relayId: string | null
): Promise<PersistedRelay> {
  if (!relayId) throw new Error("Choose a Relay to update")
  const relay = relays.find((candidate) => candidate.id === relayId)
  if (!relay) throw new Error("Relay not found")
  return relay
}

async function coLocatedRelay(
  relays: Array<PersistedRelay>,
  container: string,
  relayRpc: typeof import("@/lib/relay-connection").relayRpc
): Promise<PersistedRelay> {
  const candidates = await Promise.all(
    relays.map((relay) =>
      Effect.runPromise(
        Effect.tryPromise({
          try: async () => {
            const inspection = systemInspectionSchema.parse(
              await relayRpc(
                relay,
                "relay.system.inspect",
                { container },
                5_000
              )
            )
            return inspection.component === "hearth" &&
              inspection.sameInstallation
              ? relay
              : null
          },
          catch: (cause) => cause,
        }).pipe(Effect.catch(() => Effect.succeed(null)))
      )
    )
  )
  const selected = candidates.find((relay) => relay)
  if (selected) return selected
  throw new Error(
    "Hearth updates require a paired Relay on the same Docker host"
  )
}

/**
 * Whether Hearth runs an older release than the latest, which Relays update
 * to. A Relay ahead of Hearth may not connect to it: only a Relay behind it
 * is supported, for as long as Hearth takes to update it. A development or
 * local build isn't a release, so it doesn't hold Relays back.
 */
function hearthBehindLatest(
  releases: Parameters<typeof compareLatestReleaseVersion>[1]
): boolean {
  return (
    import.meta.env.VITE_KILN_RELEASE_BUILD === true &&
    compareLatestReleaseVersion(import.meta.env.VITE_KILN_VERSION, releases) ===
      1
  )
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Update could not start."
}

function parseUpdateOperations(value: unknown) {
  const batch = z.array(updateOperationSchema).safeParse(value)
  if (batch.success) return batch.data
  return [updateOperationSchema.parse(value)]
}

export type UpdateOverview = Awaited<ReturnType<typeof getUpdateOverview>>

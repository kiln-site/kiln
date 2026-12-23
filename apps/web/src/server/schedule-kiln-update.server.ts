import { longestWorkWaitMs, relaySubject } from "@workspace/contracts"
import { Clock, Effect, Result, Schema } from "effect"
import { DurableClock } from "effect/workflow"

import { ReleaseManifestSchema } from "@/effect/github-releases"
import { scheduledKilnReleasesEffect } from "@/effect/kiln-release-feed"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin } from "@/lib/access-control"
import { compareLatestReleaseVersion } from "@/lib/release-version"
import { systemUpdateRequest } from "@/lib/update-manifest"
import { currentActingUser } from "@/operations/acting-user"
import { durableOperation, startDurableOperation } from "@/operations/durable"
import { exclusive, hearthKey, partKey, relayKey } from "@/operations/lanes"
import { relayCommand } from "@/operations/relay-command"
import { relayWorkWaitEffect } from "./relay-work.server"
import type { ScheduleStep } from "./schedule-actions.server"
import { inspectKilnForUpdate } from "./updates"

const Batch = Schema.Struct({
  relayId: Schema.String,
  targets: Schema.Array(
    Schema.Struct({
      component: Schema.Literals(["hearth", "relay"]),
      targetContainer: Schema.String,
    })
  ),
})
const includesHearth = (batch: typeof Batch.Type) =>
  batch.targets.some(({ component }) => component === "hearth")

const administrator = (id: string) =>
  currentActingUser(id, null).pipe(
    Effect.filterOrFail(
      isPlatformAdmin,
      () => new Error("Only a platform administrator can update Kiln")
    )
  )

// Who the Relays' audit names: the administrator whose schedule this is,
// rechecked on each send, or nobody when Hearth updates itself.
const subjectFor = (actorId: string | null) =>
  actorId === null
    ? Effect.succeed(undefined)
    : administrator(actorId).pipe(Effect.map((user) => relaySubject({ user })))

class KilnUpdateError extends Schema.TaggedError<KilnUpdateError>()(
  "KilnUpdateError",
  { message: Schema.String }
) {}

// Pin the release and every Docker target before handing the first batch to
// the Relay. A newer release, a newly paired Relay or an absent browser
// cannot change the plan when Hearth starts again.
export const scheduledKilnUpdate = durableOperation({
  kind: "updates.kiln",
  version: 1,
  doing: () => "Updating Kiln",
  input: Schema.Struct({
    // Null when Kiln's own Update Kiln automation started it.
    actorId: Schema.NullOr(Schema.String),
    aliases: Schema.Array(Schema.String),
    batches: Schema.Array(Batch),
    expiresAt: Schema.Number,
    manifest: ReleaseManifestSchema,
    previousVersion: Schema.String,
  }),
  error: KilnUpdateError,
  locks: ({ batches }) => [
    ...(batches.some(includesHearth) ? [exclusive(hearthKey)] : []),
    ...batches.map(({ relayId }) =>
      exclusive(partKey(relayKey(relayId), "process"))
    ),
  ],
  run: (
    { actorId, aliases, batches, expiresAt, manifest, previousVersion },
    { id }
  ) =>
    Effect.gen(function* () {
      const current = import.meta.env.VITE_KILN_VERSION
      const host = batches.find(includesHearth)
      const expired = new KilnUpdateError({
        message: "The scheduled Kiln update expired",
      })
      const send = (batch: typeof Batch.Type) =>
        Effect.gen(function* () {
          const remaining = expiresAt - (yield* Clock.currentTimeMillis)
          if (remaining <= 0) return yield* expired
          // The journal settles an interrupted handoff without submitting
          // another replacement. Recheck the account on each actual send.
          yield* relayCommand({
            name: `update/${batch.relayId}`,
            operation: "relay.update.apply",
            relayId: batch.relayId,
            // Kept as it was first sent, though what it waits for is asked
            // as it's sent: a Relay that has it already isn't sent it again.
            payload: systemUpdateRequest(manifest, batch.targets, {
              requestId: id,
            }),
            sendPayload: relayWorkWaitEffect(batch.relayId).pipe(
              // One nobody could work out is the longest, not none.
              Effect.orElseSucceed(() => longestWorkWaitMs),
              Effect.map((waitMs) =>
                systemUpdateRequest(manifest, batch.targets, {
                  requestId: id,
                  waitMs,
                })
              )
            ),
            subject: subjectFor(actorId),
            timeoutMs: 15 * 60_000,
          }).pipe(
            Effect.timeoutOrElse({
              duration: remaining,
              orElse: () => Effect.fail(expired),
            }),
            Effect.mapError(
              (error) =>
                new KilnUpdateError({
                  message: `${batch.relayId}: ${error.message}`,
                })
            )
          )
        })
      if (
        current !== manifest.version &&
        !aliases.includes(current) &&
        current !== manifest.imageVersion
      ) {
        if (!host || current !== previousVersion) {
          return yield* new KilnUpdateError({
            message: "Hearth is running a different release than expected",
          })
        }
        yield* send(host)
        // Only the replacement Hearth may progress to other Relays. If it
        // never comes up, let this plan expire on the old Hearth.
        if (batches.length === 1) return
        for (let attempt = 0; ; attempt++) {
          if ((yield* Clock.currentTimeMillis) >= expiresAt)
            return yield* expired
          yield* DurableClock.sleep({
            name: `restart/${attempt}`,
            duration: "30 seconds",
          })
        }
      }
      const outcomes = yield* Effect.forEach(
        batches.filter((batch) => batch !== host),
        (batch) => Effect.result(send(batch)),
        { concurrency: 8 }
      )
      const failures = outcomes.flatMap((outcome) =>
        Result.isFailure(outcome) ? [outcome.failure.message] : []
      )
      if (failures.length)
        return yield* new KilnUpdateError({ message: failures.join("; ") })
    }),
})

/**
 * Installs the latest release on the channel Kiln follows, stable or
 * nightly, on Hearth and every Relay that is behind it, as an
 * administrator's schedule or as Kiln's own Update Kiln automation, which
 * has no person behind it.
 */
export async function scheduleKilnUpdate({
  caller: { user },
  runId,
  target,
}: ScheduleStep): Promise<void> {
  if ((user && !isPlatformAdmin(user)) || target.kind !== "relay") {
    throw new Error("Only a platform administrator can update Kiln")
  }
  if (import.meta.env.VITE_KILN_RELEASE_BUILD !== true) {
    // A development build has no release to move to, so Kiln's own
    // automation has nothing to do there.
    if (!user) return
    throw new Error("Scheduled updates require a release build of Kiln")
  }
  const feed = await runAppEffect(
    "Updates.latest",
    scheduledKilnReleasesEffect()
  )
  if (feed.failed) throw new Error("Could not check the latest Kiln release")
  const previousVersion = import.meta.env.VITE_KILN_VERSION
  // The releases on the channel Kiln follows, what's behind on it, and the
  // newest release's manifest, which names the build it was promoted from.
  const { batches, manifest, releases } = await inspectKilnForUpdate(
    user,
    feed.releases
  )
  const latest = releases[0]
  if (!latest) return
  const comparison = compareLatestReleaseVersion(previousVersion, releases)
  if (comparison === null || comparison < 0)
    throw new Error("Cannot verify an upgrade to this release")
  if (batches.length === 0 || !manifest) return
  await runAppEffect(
    "Schedules.updateKiln",
    Effect.gen(function* () {
      yield* startDurableOperation(
        scheduledKilnUpdate,
        {
          actorId: user?.id ?? null,
          aliases: latest.aliases,
          batches,
          // The Relay that replaces Hearth may first wait for its own
          // deployments.
          expiresAt:
            (yield* Clock.currentTimeMillis) + 30 * 60_000 + longestWorkWaitMs,
          manifest,
          previousVersion,
        },
        {
          actorId: user?.id ?? null,
          ...(user && { authorize: administrator(user.id) }),
          idempotencyKey: runId,
          initiator: "system",
        }
      )
    })
  )
}

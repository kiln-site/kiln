import { relaySubject } from "@workspace/contracts"
import { Clock, Effect, Result, Schema } from "effect"
import { DurableClock } from "effect/workflow"

import {
  kilnReleaseManifestEffect,
  ReleaseManifestSchema,
} from "@/effect/github-releases"
import { latestKilnReleasesEffect } from "@/effect/kiln-release-feed"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin } from "@/lib/access-control"
import { compareLatestReleaseVersion } from "@/lib/release-version"
import {
  systemUpdateRequest,
  validateUpdateManifest,
} from "@/lib/update-manifest"
import { currentActingUser } from "@/operations/acting-user"
import { durableOperation, startDurableOperation } from "@/operations/durable"
import { exclusive, hearthKey, partKey, relayKey } from "@/operations/lanes"
import { relayCommand } from "@/operations/relay-command"
import type { PersonScheduleStep } from "./schedule-actions.server"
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
    actorId: Schema.String,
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
            payload: systemUpdateRequest(manifest, batch.targets, id),
            subject: administrator(actorId).pipe(
              Effect.map((user) => relaySubject({ user }))
            ),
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

export async function scheduleKilnUpdate({
  caller: { user },
  runId,
  target,
}: PersonScheduleStep): Promise<void> {
  if (!isPlatformAdmin(user) || target.kind !== "relay") {
    throw new Error("Only a platform administrator can update Kiln")
  }
  if (import.meta.env.VITE_KILN_RELEASE_BUILD !== true) {
    throw new Error("Scheduled updates require a release build of Kiln")
  }
  const { failed, releases } = await runAppEffect(
    "Updates.latest",
    latestKilnReleasesEffect()
  )
  const latest = releases[0]
  if (failed || !latest)
    throw new Error("Could not check the latest Kiln release")
  const previousVersion = import.meta.env.VITE_KILN_VERSION
  const comparison = compareLatestReleaseVersion(previousVersion, releases)
  if (comparison === null || comparison < 0)
    throw new Error("Cannot verify an upgrade to this release")
  const batches = await inspectKilnForUpdate(user, releases)
  if (batches.length === 0) return
  const manifest = await runAppEffect(
    "Updates.manifest",
    kilnReleaseManifestEffect(latest.tag)
  )
  validateUpdateManifest(manifest, latest.version, "relay")
  await runAppEffect(
    "Schedules.updateKiln",
    Effect.gen(function* () {
      yield* startDurableOperation(
        scheduledKilnUpdate,
        {
          actorId: user.id,
          aliases: latest.aliases,
          batches,
          expiresAt: (yield* Clock.currentTimeMillis) + 30 * 60_000,
          manifest,
          previousVersion,
        },
        {
          actorId: user.id,
          authorize: administrator(user.id),
          idempotencyKey: runId,
          initiator: "system",
        }
      )
    })
  )
}

import { assert, layer } from "@effect/vitest"
import { Effect, Layer, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import {
  requestNamedVolumeDeletionRowEffect,
  requestResourceDeletionRowEffect,
} from "@/effect/resource-deletions"
import { disposeAppRuntime } from "@/effect/runtime"
import { operationsAtRest } from "@/operations/test/at-rest"
import { testOperationsEngine } from "@/operations/test/engine"
import { stopScheduleDeliveries } from "@/server/schedule-deployment.server"
import { TestDatabase, describeMysql } from "@/test/database"
import { selectRows } from "@/test/seed"
import {
  appId,
  appRecords,
  deletionRelay as relay,
  deletionUntil as until,
  failBackup,
  nextBackup,
  owner,
  relayId,
  seedApp,
  seedDeletion as seed,
  serverId,
  serverRecords,
  stranger,
  volumeId,
} from "@/test/resource-deletion"

import {
  cancelResourceDeletionEffect,
  deleteResource,
  keepResource,
  requestResourceDeletionEffect,
} from "./resource-deletion.server"
import { rewriteTailscaleDns } from "./tunnel-dns.server"

// The Relay is the only fake (test/resource-deletion.ts).
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  ...(await import("@/test/resource-deletion")).deletionRelayConnection,
}))
vi.mock("@/lib/authorization-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authorization-delivery")>()),
  wakeAuthorizationDelivery: () => undefined,
}))

// Schedule sends its deletions set off in the background finish before
// the database closes.
afterAll(async () => {
  await stopScheduleDeliveries()
  await disposeAppRuntime()
})

const Lanes = testOperationsEngine(
  Layer.mergeAll(
    deleteResource.layer,
    keepResource.layer,
    rewriteTailscaleDns.layer
  )
).pipe(Layer.provideMerge(TestDatabase))

const deleteServer = (user = owner) =>
  requestResourceDeletionEffect({
    finalBackup: false,
    kind: "instance",
    relayId,
    resourceId: serverId,
    storageId: null,
    user,
  })

// A CLI credential's ID, as Hearth issues them.
const cliCredential = "3f6c1b8e-2a4d-4c7f-9b1e-5d8a0c2e4f61"

// Until every operation has let go of its lanes: a deletion's row says it
// ended a moment before, and what is asked next would be refused as busy.
const atRest = selectRows<{ state: string }>("operation").pipe(
  Effect.repeat({
    schedule: Schedule.spaced("100 millis"),
    until: operationsAtRest,
  }),
  Effect.timeout("45 seconds")
)

describeMysql("Deleting a game server or database", () => {
  layer(Lanes)((it) => {
    // A deletion runs as Hearth's own work once it's asked for, so each
    // change it sends its Relay says who asked: the CLI credential that
    // deleted it, and whoever kept it, not the one who had asked to delete.
    it.effect(
      "tells its Relay each step as whoever asked for it, the CLI included",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* seedApp([{ id: volumeId }])
          const throughCli = (finalBackup: boolean) =>
            requestResourceDeletionEffect({
              credentialId: cliCredential,
              finalBackup,
              kind: "volume",
              relayId,
              resourceId: volumeId,
              storageId: null,
              user: owner,
            })

          // Its final backup fails, so it stops frozen, and is kept.
          yield* throughCli(true)
          yield* failBackup(yield* nextBackup(volumeId, null))
          yield* until(volumeId, ["failed"])
          yield* atRest
          // By someone else, from a page.
          yield* cancelResourceDeletionEffect({
            kind: "volume",
            relayId,
            resourceId: volumeId,
            user: stranger,
          })
          yield* until(volumeId, ["cancelled"])
          yield* atRest
          // Then deleted, through the CLI again.
          yield* throughCli(false)
          const done = yield* until(volumeId, ["completed", "failed"])

          assert.strictEqual(done?.status, "completed")
          const cli = `cli/${cliCredential}/${owner.id}`
          const steps = [
            "resource.freeze",
            "resource.unfreeze",
            "relay.volumes.delete",
          ]
          assert.deepStrictEqual(
            relay.subjects.filter(([operation]) => steps.includes(operation)),
            [
              ["resource.freeze", cli],
              ["resource.unfreeze", stranger.id],
              ["resource.freeze", cli],
              ["relay.volumes.delete", cli],
            ]
          )
        }).pipe(TestClock.withLive),
      120_000
    )

    // The volumes an App used are no App's: its deletion removes the App
    // alone, whoever else uses them or doesn't. What it keeps is on them,
    // so nothing is backed up first, even when a final backup is asked for.
    it.effect(
      "deletes an App without any volume it used, and takes no backup of it",
      () =>
        Effect.gen(function* () {
          const otherApp = "c".repeat(12)
          const shared = "d".repeat(40)
          yield* seed
          yield* seedApp([
            { id: volumeId, users: [{ appId, configured: true }] },
            {
              id: shared,
              users: [
                { appId, configured: false },
                { appId: otherApp, configured: false },
              ],
            },
          ])

          yield* requestResourceDeletionEffect({
            finalBackup: true,
            kind: "app",
            relayId,
            resourceId: appId,
            storageId: null,
            user: owner,
          })
          const done = yield* until(appId, ["completed", "failed"])

          assert.strictEqual(done?.status, "completed")
          assert.isFalse(relay.apps.has(appId))
          assert.deepStrictEqual(
            relay.volumes.map((volume) => volume.id),
            [volumeId, shared]
          )
          assert.lengthOf(yield* selectRows("backup"), 0)
        }).pipe(TestClock.withLive),
      90_000
    )

    // Asked to, an App's deletion deletes volumes after it: those named,
    // once the App is gone from its Relay, and no other.
    it.effect(
      "deletes the volumes named with an App once it is gone, and no other",
      () =>
        Effect.gen(function* () {
          const otherApp = "c".repeat(12)
          const shared = "d".repeat(40)
          yield* seed
          yield* seedApp([
            { id: volumeId, users: [{ appId, configured: true }] },
            {
              id: shared,
              users: [
                { appId, configured: false },
                { appId: otherApp, configured: false },
              ],
            },
          ])

          yield* requestResourceDeletionEffect({
            finalBackup: false,
            kind: "app",
            relayId,
            resourceId: appId,
            storageId: null,
            user: owner,
            volumeIds: [volumeId],
          })
          const app = yield* until(appId, ["completed", "failed"])
          const volume = yield* until(volumeId, ["completed", "failed"])

          assert.strictEqual(app?.status, "completed")
          assert.strictEqual(volume?.status, "completed")
          assert.deepStrictEqual(
            relay.volumes.map((candidate) => candidate.id),
            [shared]
          )
          // The volume goes only after the App that used it.
          assert.isBelow(
            relay.changes.indexOf("app.delete"),
            relay.changes.indexOf("relay.volumes.delete")
          )
        }).pipe(TestClock.withLive),
      90_000
    )

    // An App's deletion that stopped after handing a volume off is tried
    // again to hand off the rest. The volume handed off has its own
    // deletion by then, which may have failed and been kept: asking again
    // must not start it again and delete what someone chose to keep.
    it.effect(
      "asks for a named volume's deletion once, and never again after it is kept",
      () =>
        Effect.gen(function* () {
          const other = "e".repeat(40)
          yield* seed
          yield* seedApp([
            { id: volumeId, users: [{ appId, configured: true }] },
            { id: other, users: [{ appId, configured: true }] },
          ])
          const parent = yield* requestResourceDeletionRowEffect({
            finalBackup: false,
            kind: "app",
            relayId,
            resourceId: appId,
            storageId: null,
            user: owner,
            volumeIds: [volumeId, other],
          })
          const ask = requestNamedVolumeDeletionRowEffect({
            credentialId: null,
            namedBy: parent.id,
            relayId,
            user: owner,
            volumeId,
          })

          const first = yield* ask
          assert.strictEqual(first?.status, "pending")
          // Its own deletion failed, and someone kept the volume.
          const database = yield* Database
          yield* database.execute(
            "test.keepVolume",
            `UPDATE kiln_resource_deletion
                SET status = 'cancelled' WHERE id = ?`,
            [first!.id]
          )

          assert.isNull(yield* ask)
          const rows = yield* selectRows<{
            attempt: number
            resource_id: string
            status: string
            volume_ids: unknown
          }>("resource_deletion")
          const kept = rows.find((row) => row.resource_id === volumeId)
          assert.deepInclude(kept, { attempt: 1, status: "cancelled" })
          // The other is still the App's deletion's to hand off.
          assert.deepStrictEqual(
            rows.find((row) => row.resource_id === appId)?.volume_ids,
            [other]
          )
        }).pipe(TestClock.withLive),
      90_000
    )

    it.effect(
      "deletes nothing of a volume when its final backup fails",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* seedApp([{ id: volumeId }])

          // A Kiln volume's only backup fails.
          yield* requestResourceDeletionEffect({
            finalBackup: true,
            kind: "volume",
            relayId,
            resourceId: volumeId,
            storageId: null,
            user: owner,
          })
          yield* failBackup(yield* nextBackup(volumeId, null))
          const volume = yield* until(volumeId, ["completed", "failed"])

          assert.strictEqual(volume?.status, "failed")
          // Frozen, and nothing deleted, on the Relay or in Hearth.
          assert.deepStrictEqual(relay.changes, ["resource.freeze"])
          assert.isTrue(relay.apps.has(appId))
          assert.deepStrictEqual(
            relay.volumes.map((candidate) => candidate.id),
            [volumeId]
          )
          assert.deepStrictEqual(yield* appRecords, [appId])
        }).pipe(TestClock.withLive),
      90_000
    )

    it.effect(
      "touches nothing when the person who asked can no longer delete it",
      () =>
        Effect.gen(function* () {
          yield* seed

          yield* deleteServer(stranger)
          const failed = yield* until(serverId, ["failed", "completed"])

          assert.strictEqual(failed?.status, "failed")
          assert.deepStrictEqual(relay.changes, [])
          assert.deepStrictEqual(yield* serverRecords, [serverId])

          // Nor an App's build stopped for them.
          yield* seedApp([])
          yield* requestResourceDeletionEffect({
            finalBackup: false,
            kind: "app",
            relayId,
            resourceId: appId,
            storageId: null,
            user: stranger,
          }).pipe(Effect.ignore)
          yield* until(appId, ["failed", "completed"])
          assert.deepStrictEqual(relay.changes, [])
          assert.deepStrictEqual(yield* appRecords, [appId])
        }).pipe(TestClock.withLive),
      60_000
    )
  })
})

import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import { testOperationsEngine } from "@/operations/test/engine"
import { stopScheduleDeliveries } from "@/server/schedule-deployment.server"
import { TestDatabase, describeMysql } from "@/test/database"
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
  volumeId,
} from "@/test/resource-deletion"

import {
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

describeMysql("Deleting an App or a volume", () => {
  layer(Lanes)((it) => {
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
  })
})

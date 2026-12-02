import { assert, layer } from "@effect/vitest"
import { parseCliRelaySubject } from "@workspace/contracts"
import { Effect, Exit, Layer, Ref, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { disposeAppRuntime } from "@/effect/runtime"
import { auditActorForSubject } from "@/lib/hearth-audit.server"
import { OperationsEngine } from "@/operations/engine"
import {
  OperationsEngineService,
  type OperationsEngineContext,
} from "@/operations/engine-service"
import { stopScheduleDeliveries } from "@/server/schedule-deployment.server"
import { TestDatabase, describeMysql } from "@/test/database"
import {
  deletionRelay as relay,
  deletionUntil as until,
  finishBackup,
  nextBackup,
  owner,
  relayId,
  seedApp,
  seedDeletion as seed,
  serverId,
  volumeId,
} from "@/test/resource-deletion"
import { insertRows, selectRows } from "@/test/seed"

import {
  deleteResource,
  keepResource,
  requestResourceDeletionEffect,
} from "./resource-deletion.server"

// The Relay is the only fake (test/resource-deletion.ts). This suite runs
// its own engines, one Hearth after another, so it has a file of its own.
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

// Hearths that run one after another on one database: each start builds a
// new engine, which Hearth's engine service then hands out.
const hearths = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const database = yield* Database
  const current = yield* Ref.make<OperationsEngineContext | null>(null)
  const service = OperationsEngineService.of({
    engine: Ref.get(current).pipe(
      Effect.flatMap((engine) =>
        engine ? Effect.succeed(engine) : Effect.never
      )
    ),
  })
  const startHearth = Effect.gen(function* () {
    const scope = yield* Scope.make()
    const engine = yield* Layer.buildWithScope(
      Layer.mergeAll(deleteResource.layer, keepResource.layer).pipe(
        Layer.provideMerge(OperationsEngine),
        Layer.provide(Layer.succeed(SqlClient.SqlClient)(sql)),
        Layer.provide(Layer.succeed(Database)(database)),
        Layer.provide(Layer.succeed(OperationsEngineService)(service))
      ),
      scope
    )
    yield* Ref.set(current, engine)
    return scope
  })
  return { service, startHearth }
})

const stopHearth = (scope: Scope.Closeable) =>
  Scope.close(scope, Exit.void).pipe(Effect.timeoutOption("10 seconds"))

// A schedule that backs up only the game server, which its deletion
// deletes, telling the Relay to forget it.
const scheduleId = "11111111-1111-4111-8111-111111111111"
const seedSchedule = Effect.gen(function* () {
  const at = 1_767_225_600_000
  yield* insertRows("schedule", {
    created_at: at,
    created_by: owner.id,
    cron_expression: "0 3 * * *",
    enabled: true,
    id: scheduleId,
    name: "Nightly",
    revision: 1,
    updated_at: at,
  })
  yield* insertRows("schedule_action", {
    action_config: JSON.stringify({
      duration: 5,
      id: "a1111111-1111-4111-8111-111111111111",
      type: "wait",
      unit: "seconds",
    }),
    action_type: "wait",
    created_at: at,
    id: "a1111111-1111-4111-8111-111111111111",
    position: 0,
    schedule_id: scheduleId,
  })
  yield* insertRows("schedule_target", {
    created_at: at,
    relay_id: relayId,
    schedule_id: scheduleId,
    target_id: serverId,
    target_kind: "instance",
    target_name: "Survival",
  })
  yield* insertRows("schedule_deployment", {
    acknowledged_revision: 1,
    created_at: at,
    desired_revision: 1,
    relay_id: relayId,
    schedule_id: scheduleId,
    status: "applied",
    updated_at: at,
  })
})

// A CLI credential's ID, as Hearth issues them.
const cliCredential = "3f6c1b8e-2a4d-4c7f-9b1e-5d8a0c2e4f61"

describeMysql("A deletion across a Hearth restart", () => {
  layer(TestDatabase)((it) => {
    // Asked for through the CLI, the deletion tells its Relay so for as
    // long as it runs, from the Hearth that resumes it too, and records
    // the CLI as who asked.
    it.effect(
      "asks its Relay as the CLI that asked for it, after a restart too",
      () =>
        Effect.gen(function* () {
          const { service, startHearth } = yield* hearths
          yield* seed
          yield* seedSchedule

          const first = yield* startHearth
          yield* requestResourceDeletionEffect({
            credentialId: cliCredential,
            finalBackup: true,
            kind: "instance",
            relayId,
            resourceId: serverId,
            storageId: null,
            user: owner,
          }).pipe(Effect.provideService(OperationsEngineService, service))
          const archive = yield* nextBackup(serverId, null)
          yield* stopHearth(first)
          const before = relay.subjects.length

          const second = yield* startHearth
          yield* finishBackup(archive)
          const done = yield* until(serverId, ["completed", "failed"])
          yield* stopHearth(second)

          assert.strictEqual(done?.status, "completed")
          const cli = `cli/${cliCredential}/owner`
          // Both Hearth's audit and the Relay's read it as the CLI's.
          assert.deepStrictEqual(auditActorForSubject(cli), {
            credentialId: cliCredential,
            kind: "cli",
            userId: "owner",
          })
          assert.deepStrictEqual(parseCliRelaySubject(cli), {
            credentialId: cliCredential,
            userId: "owner",
          })
          const askedAs = (from: number, operation: string) =>
            relay.subjects
              .slice(from)
              .filter(([asked]) => asked === operation)
              .map(([, subject]) => subject)
          // Its final backup, before the restart, which Hearth's own
          // reconciling sends again as itself; and its schedule, by the
          // Hearth that resumed it. Nothing is asked as the person alone.
          assert.strictEqual(askedAs(0, "backup.task.enqueue")[0], cli)
          assert.deepStrictEqual(askedAs(before, "schedule.remove"), [cli])
          assert.sameMembers(
            [...new Set(relay.subjects.map(([, subject]) => subject))],
            [cli, undefined]
          )
          const [row] = yield* selectRows<{ actor: unknown }>(
            "resource_deletion"
          )
          // MariaDB hands JSON back as text.
          const actor =
            typeof row?.actor === "string" ? JSON.parse(row.actor) : row?.actor
          assert.include(actor, { credentialId: cliCredential })
        }).pipe(TestClock.withLive),
      120_000
    )

    it.effect(
      "takes a volume's final backup across a restart, once, then deletes it",
      () =>
        Effect.gen(function* () {
          const { service, startHearth } = yield* hearths
          yield* seed
          // A volume nothing uses, and so one that may be deleted.
          yield* seedApp([{ id: volumeId }])

          const first = yield* startHearth
          yield* requestResourceDeletionEffect({
            finalBackup: true,
            kind: "volume",
            relayId,
            resourceId: volumeId,
            storageId: null,
            user: owner,
          }).pipe(Effect.provideService(OperationsEngineService, service))
          const archive = yield* nextBackup(volumeId, null)
          // Hearth stops while its backup runs.
          yield* stopHearth(first)

          const second = yield* startHearth
          yield* finishBackup(archive)
          const done = yield* until(volumeId, ["completed", "failed"])
          yield* stopHearth(second)

          assert.strictEqual(done?.status, "completed")
          const backups = yield* selectRows<{
            reason: string
            target_id: string
            target_kind: string
          }>("backup")
          assert.sameDeepMembers(
            backups.map((backup) => [
              backup.target_kind,
              backup.target_id,
              backup.reason,
            ]),
            [["volume", volumeId, "final_delete"]]
          )
          // Frozen, backed up, then deleted.
          assert.deepStrictEqual(relay.changes, [
            "resource.freeze",
            "relay.volumes.delete",
          ])
          assert.deepStrictEqual(relay.volumes, [])
        }).pipe(TestClock.withLive),
      120_000
    )
  })
})

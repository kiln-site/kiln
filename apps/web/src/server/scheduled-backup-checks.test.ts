import { assert, layer } from "@effect/vitest"
import type { ScheduleDefinition } from "@workspace/contracts/schedules"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import {
  createAppRecordEffect,
  updateAppConfigEffect,
} from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  deployScheduleToRelay,
  insertSchedule,
  stopScheduleDeliveries,
  upsertDeployment,
} from "@/server/schedule-deployment.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, selectRows } from "@/test/seed"

// The Relay is the fake: it has some volumes, and takes the schedules Hearth
// sends it.
const relay = vi.hoisted(() => ({
  applied: [] as Array<{
    actions: Array<{
      executions?: Array<{
        appIds?: Array<string>
        refusal?: string | null
        targetId: string
      }>
    }>
  }>,
  // Volumes its Apps name that it doesn't have.
  missing: [] as Array<{ appId: string; volumeId: string }>,
  // The Kiln volumes it has, each with the Apps that use it.
  volumes: [] as Array<{ id: string; users: Array<string> }>,
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: { generation?: number; id: string; revision: number }
  ) => {
    if (operation === "relay.volumes.read") {
      return {
        filesAvailable: false,
        measuring: false,
        missing: relay.missing,
        protection: { ready: true, reason: null },
        uncovered: [],
        volumes: relay.volumes.map(({ id, users }) => ({
          createdAt: null,
          dockerName: `kiln-${id.slice(0, 8)}`,
          id,
          kind: "kiln",
          mountpoint: null,
          mounts: [],
          name: "media",
          owner: null,
          sizeBytes: null,
          users: users.map((appId) => ({
            appId,
            composeKey: null,
            configured: true,
            mounted: false,
          })),
        })),
      }
    }
    // It takes whichever volumes a configuration says it mounts.
    if (operation === "app.volumes.write") return {}
    if (operation !== "schedule.apply") {
      throw new Error(`Unexpected Relay operation ${operation}`)
    }
    relay.applied.push(payload as unknown as (typeof relay.applied)[number])
    return {
      acknowledgedGeneration: payload.generation,
      acknowledgedRevision: payload.revision,
      nextRunAt: null,
      scheduleId: payload.id,
    }
  },
}))

// Sends a test set off in the background finish before the database closes.
afterAll(async () => {
  await stopScheduleDeliveries()
  await disposeAppRuntime()
})

// App configurations are kept encrypted.
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

const relayId = "relay-one"
const at = 1_767_225_600_000

const backupSchedule = (apps: ReadonlyArray<string>): ScheduleDefinition => ({
  actions: [
    {
      destination: { kind: "local" },
      id: "22222222-2222-4222-8222-222222222222",
      mode: "full",
      name: "Nightly",
      type: "backup",
    },
  ],
  continueOnFailure: false,
  cron: "0 3 * * *",
  enabled: true,
  id: "33333333-3333-4333-8333-333333333333",
  name: "Nightly backups",
  revision: 1,
  targets: apps.map((id) => ({
    id,
    kind: "app",
    name: id.slice(0, 4),
    relayId,
  })),
})

// The schedule saved, as Hearth keeps it, then sent to its Relay.
const deploy = (schedule: ScheduleDefinition) =>
  Effect.gen(function* () {
    const database = yield* Database
    yield* database.transaction("test.schedule", (transaction) =>
      insertSchedule(transaction, schedule, "owner", at)
    )
    const [persisted] = yield* Effect.promise(listPersistedRelays)
    yield* Effect.promise(async () => {
      await upsertDeployment(schedule.id, relayId, 1, "pending")
      await deployScheduleToRelay(schedule, schedule.targets, persisted)
    })
  })

// What the last schedule the Relay got says of each target's backup.
const executions = () =>
  Object.fromEntries(
    (relay.applied.at(-1)?.actions[0]?.executions ?? []).map((execution) => [
      execution.targetId,
      execution,
    ])
  )

const seed = Effect.gen(function* () {
  yield* resetDatabase
  relay.applied.length = 0
  relay.missing = []
  relay.volumes = []
  yield* insertRelay(relayId)
})

describeMysql("Scheduled backups, checked before they run", () => {
  layer(TestDatabase)((it) => {
    // What an App keeps is on the volumes it mounts. A schedule that left
    // one out would say an App was backed up when it wasn't, and one that
    // asked for a volume once for each App that uses it would back it up
    // more than once.
    it.effect(
      "sends an App's backup with every volume it uses, each once, and refuses one that would run short",
      () =>
        Effect.gen(function* () {
          const [site, blog, shop] = ["d", "e", "f"].map((letter) =>
            letter.repeat(12)
          ) as [string, string, string]
          const [media, uploads, gone] = ["1", "2", "3"].map((digit) =>
            digit.repeat(40)
          ) as [string, string, string]
          const mounting = (appId: string, volumeIds: ReadonlyArray<string>) =>
            createAppRecordEffect({
              appId,
              createdBy: "owner",
              mounts: volumeIds.map((volumeId, index) => ({
                id: `mount${index}${appId.slice(0, 6)}`,
                readOnly: false,
                service: null,
                source: { type: "volume" as const, volumeId },
                target: `/data${index}`,
              })),
              name: appId.slice(0, 4),
              relayId,
            })
          const refusals = () =>
            Object.fromEntries(
              Object.values(executions()).map((execution) => [
                execution.targetId,
                execution.refusal ?? null,
              ])
            )

          // Its own volume and one another App uses too: each is sent, with
          // somewhere to go.
          yield* seed
          relay.volumes = [
            { id: media, users: [site, blog] },
            { id: uploads, users: [site] },
          ]
          yield* mounting(site, [media, uploads])
          yield* deploy(backupSchedule([site]))
          // Its volumes, and nothing of the App itself.
          assert.deepStrictEqual(refusals(), {
            [media]: null,
            [uploads]: null,
          })
          // It lets go of one: what was sent no longer holds, and is owed
          // again.
          const owed = Effect.map(
            selectRows<{ status: string }>("schedule_deployment"),
            ([row]) => row?.status
          )
          assert.strictEqual(yield* owed, "applied")
          yield* updateAppConfigEffect(relayId, site, (config) => ({
            ...config,
            mounts: config.mounts.slice(0, 1),
          }))
          assert.strictEqual(yield* owed, "pending")

          // Two Apps of one step that use the same volume: it is sent
          // once, naming both.
          yield* seed
          relay.volumes = [{ id: media, users: [site, blog] }]
          yield* mounting(site, [media])
          yield* mounting(blog, [media])
          yield* deploy(backupSchedule([site, blog]))
          const sent = relay.applied.at(-1)?.actions[0]?.executions ?? []
          assert.sameMembers(
            sent.map((execution) => execution.targetId),
            [media]
          )
          assert.deepStrictEqual(executions()[media]?.appIds, [site, blog])
          assert.deepStrictEqual(refusals(), { [media]: null })

          // A volume its configuration mounts that its Relay doesn't have is
          // sent refused, so the App isn't backed up short, nor is the App
          // it shares another with.
          yield* seed
          relay.volumes = [{ id: uploads, users: [shop, site] }]
          yield* mounting(shop, [uploads, gone])
          yield* mounting(site, [uploads])
          yield* deploy(backupSchedule([shop, site]))
          assert.sameMembers(Object.keys(refusals()), [uploads, gone])
          for (const refusal of Object.values(refusals())) {
            assert.include(refusal, "A volume this App mounts is missing")
          }

          // A volume its Compose file declares, which only its Relay knows
          // of, is gone from the Relay: refused the same, where a backup
          // of the one left would pass for all the App keeps.
          yield* seed
          relay.volumes = [{ id: media, users: [site] }]
          relay.missing = [{ appId: site, volumeId: gone }]
          yield* mounting(site, [])
          yield* deploy(backupSchedule([site]))
          assert.sameMembers(Object.keys(refusals()), [media, gone])
          for (const refusal of Object.values(refusals())) {
            assert.include(refusal, "A volume this App mounts is missing")
          }
        })
    )
  })
})

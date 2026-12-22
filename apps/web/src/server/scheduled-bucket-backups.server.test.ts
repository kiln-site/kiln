import { assert, layer } from "@effect/vitest"
import {
  backupTaskInputSchema,
  redactRelayBackupTask,
  relayBackupTaskReportSchema,
  relayBackupTaskSchema,
} from "@workspace/contracts"
import {
  relayScheduleProjectionSchema,
  type ScheduledBucketBackupReply,
  type ScheduleDefinition,
} from "@workspace/contracts/schedules"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { saveBackupStorageEffect } from "@/backups/destinations/s3"
import { Database } from "@/effect/database"
import { reconcileBackupTaskEffect } from "@/effect/backups"
import { disposeAppRuntime } from "@/effect/runtime"
import { reconcileRelayBackups } from "@/lib/backup-reconciliation"
import { databaseTable } from "@/lib/database-config"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  deployScheduleToRelay,
  insertSchedule,
  stopScheduleDeliveries,
  upsertDeployment,
} from "@/server/schedule-deployment.server"
import { takeScheduledBucketBackups } from "@/server/scheduled-bucket-backups.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, selectRows } from "@/test/seed"
import { relayBackupTaskPage } from "@/test/relay-backup-tasks"

// A task as the Relay sends it, without the signed link it was given.
const reported = (task: unknown) =>
  relayBackupTaskReportSchema.parse(
    redactRelayBackupTask(relayBackupTaskSchema.parse(task))
  )

// The Relay is the only boundary. It takes a schedule and a backup task as
// a Relay does, refusing what it can't parse, keeps what it was sent, and
// says when a task reaches it. It makes no backups: a task it is sent has
// failed by the next time Hearth lists them.
const relay = vi.hoisted(() => {
  const arrivals = new Map<
    string,
    { readonly arrived: () => void; readonly sent: Promise<void> }
  >()
  const arrival = (taskId: string) => {
    let known = arrivals.get(taskId)
    if (!known) {
      let arrived!: () => void
      const sent = new Promise<void>((resolve) => {
        arrived = resolve
      })
      known = { arrived, sent }
      arrivals.set(taskId, known)
    }
    return known
  }
  return {
    arrivals,
    arrived: (taskId: string) => arrival(taskId).arrived(),
    schedules: [] as Array<unknown>,
    // Resolves once the Relay has been sent this task.
    sent: (taskId: string) => arrival(taskId).sent,
    tasks: new Map<string, Record<string, unknown>>(),
  }
})
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (_relay: unknown, operation: string, payload: unknown) => {
    if (operation === "schedule.apply") {
      const projection = relayScheduleProjectionSchema.parse(payload)
      relay.schedules.push(payload)
      return {
        acknowledgedGeneration: projection.generation,
        acknowledgedRevision: projection.revision,
        nextRunAt: null,
        scheduleId: projection.id,
      }
    }
    if (operation === "relay.volumes.read") {
      return {
        filesAvailable: false,
        measuring: false,
        missing: [],
        protection: { ready: true, reason: null },
        uncovered: [],
        volumes: [],
      }
    }
    if (operation === "backup.task.list") {
      const held = [...relay.tasks.values()]
      return relayBackupTaskPage(
        held.map((task) =>
          reported({
            ...task,
            error: "This Relay makes no backups",
            finishedAt: at,
            status: "failed",
          })
        ),
        payload
      )
    }
    if (operation === "backup.task.enqueue") {
      const input = backupTaskInputSchema.parse(payload)
      const task = {
        backupId: input.backupId,
        bytesCompleted: 0,
        bytesTotal: null,
        createdAt: at,
        currentArtifactId: null,
        currentPath: null,
        error: null,
        errorCode: null,
        finishedAt: null,
        input,
        inputRefreshRequired: false,
        kind: input.kind,
        phase: null,
        result: null,
        startedAt: null,
        status: "queued",
        taskId: input.taskId,
        updatedAt: at,
      }
      relay.tasks.set(input.taskId, task)
      relay.arrived(input.taskId)
      return reported(task)
    }
    throw new Error(`Unexpected Relay request ${operation}`)
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
// A destination's keys are kept encrypted.
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"s".repeat(32)}`)

afterAll(async () => {
  vi.useRealTimers()
  await stopScheduleDeliveries()
  await disposeAppRuntime()
})

const at = 1_767_225_600_000
const relayId = "a".repeat(12)
const otherRelayId = "b".repeat(12)
const server = "1".repeat(12)
const otherServer = "2".repeat(12)
const storageId = "d".repeat(12)
const volume = "3".repeat(40)
const otherVolume = "5".repeat(40)
const database = "4".repeat(12)
const scheduleId = "33333333-3333-4333-8333-333333333333"
const weeklyId = "66666666-6666-4666-8666-666666666666"
const weeklyToBucket = "77777777-7777-4777-8777-777777777777"
const toBucket = "22222222-2222-4222-8222-222222222222"
const toDisk = "44444444-4444-4444-8444-444444444444"
const stoppedToBucket = "55555555-5555-4555-8555-555555555555"
const accessKeyId = "AKIAKILNTESTKEY"
const secretAccessKey = "kiln-test-secret-access-key"

const schedule: ScheduleDefinition = {
  actions: [
    {
      destination: { kind: "storage", storageId },
      id: toBucket,
      mode: "full",
      name: "Nightly",
      type: "backup",
    },
    {
      destination: { kind: "local" },
      id: toDisk,
      mode: "full",
      name: "Nightly, kept here",
      type: "backup",
    },
    {
      consistency: "stopped",
      destination: { kind: "storage", storageId },
      id: stoppedToBucket,
      mode: "full",
      name: "Nightly, stopped",
      type: "backup",
    },
  ],
  continueOnFailure: false,
  cron: "0 3 * * *",
  enabled: true,
  id: scheduleId,
  name: "Nightly backups",
  revision: 1,
  // A game server, a volume and a database, and Kiln itself.
  targets: [
    { id: server, kind: "instance", name: "Lobby", relayId },
    { id: volume, kind: "volume", name: "Media", relayId },
    { id: otherVolume, kind: "volume", name: "Uploads", relayId },
    { id: database, kind: "database", name: "Shop", relayId },
    { id: relayId, kind: "relay", name: "Kiln", relayId },
  ],
}

const destination = (enabled: boolean) =>
  saveBackupStorageEffect({
    accessKeyId,
    allowPrivateNetwork: false,
    bucket: "kiln-backups",
    enabled,
    endpoint: "https://s3.example.test",
    forcePathStyle: false,
    id: storageId,
    name: "Team",
    objectPrefix: "team",
    ownerUserId: null,
    region: "us-east-1",
    secretAccessKey,
  })

// Two Relays, a bucket, and a schedule that backs one Relay's game server
// up to it, saved as Hearth keeps it and sent to that Relay.
const seed = Effect.gen(function* () {
  // Hearth also goes over a Relay's backups a second after it sends one, and
  // again while any is unfinished. Those passes aren't what these tests are
  // about, and one left running would read the next test's rows, so the
  // clock that starts them stands still from the first test on. Nothing
  // here waits on it.
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  }
  yield* resetDatabase
  relay.schedules.length = 0
  relay.tasks.clear()
  relay.arrivals.clear()
  yield* insertRelay(relayId, { enabled: 1 })
  yield* insertRelay(otherRelayId, { enabled: 1 })
  yield* destination(true)
  const database = yield* Database
  yield* database.transaction("test.schedule", (transaction) =>
    insertSchedule(transaction, schedule, "owner", at)
  )
  const persisted = (yield* Effect.promise(listPersistedRelays)).find(
    ({ id }) => id === relayId
  )
  yield* Effect.promise(async () => {
    await upsertDeployment(scheduleId, relayId, 1, "pending")
    await deployScheduleToRelay(schedule, schedule.targets, persisted)
  })
})

type Member = {
  targetId: string
  targetKind: "database" | "instance" | "relay" | "volume"
}
const ask = (
  from: string,
  asked: Partial<{
    actionId: string
    dueAt: number
    members: Array<Member>
    revision: number
    scheduleId: string
    scheduledAt: number
    shareNone: true
    together: true
  }> = {}
) =>
  Effect.promise(() =>
    takeScheduledBucketBackups(from, {
      actionId: asked.actionId ?? toBucket,
      dueAt: asked.dueAt ?? asked.scheduledAt ?? at,
      members: asked.members ?? [{ targetId: server, targetKind: "instance" }],
      revision: asked.revision ?? schedule.revision,
      scheduledAt: asked.scheduledAt ?? at,
      scheduleId: asked.scheduleId ?? scheduleId,
      ...(asked.shareNone ? { shareNone: true as const } : {}),
      ...(asked.together ? { together: true as const } : {}),
    })
  )

// The IDs Hearth answered for what it took of one thing.
const takenOf = (reply: ScheduledBucketBackupReply, member: Member) => {
  const backup = reply.taken
    ? reply.backups.find(
        ({ targetId, targetKind }) =>
          targetId === member.targetId && targetKind === member.targetKind
      )
    : undefined
  if (!backup) throw new Error("Hearth didn't take it")
  return backup
}

// Hearth sends what it took at once, on a fiber of its own. The Relay says
// when each task has reached it, so a test waits for the tasks themselves,
// however long they take to come.
const reachedRelay = (
  reply: ScheduledBucketBackupReply,
  members: ReadonlyArray<Member>
) =>
  Effect.promise(() =>
    Promise.all(
      members.map((member) => relay.sent(takenOf(reply, member).taskId))
    )
  )

const backups = () =>
  selectRows<{
    artifact_kind: string
    batch_id: string | null
    consistency: string | null
    id: string
    object_key: string | null
    reason: string
    relay_id: string
    schedule_id: string | null
    storage_id: string | null
    target_id: string
    target_kind: string
  }>("backup")

describeMysql("A schedule's backups to a bucket", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "sends a Relay nothing of the bucket, and takes each backup it says is due as a signed upload",
      () =>
        Effect.gen(function* () {
          yield* seed
          const member: Member = { targetId: server, targetKind: "instance" }

          // Asked twice, as each target of a batch asks for all of it: the
          // same backup, by the same IDs, both times.
          const taken = yield* ask(relayId)
          const again = yield* ask(relayId)
          yield* reachedRelay(taken, [member])

          const { backupId, taskId } = takenOf(taken, member)
          assert.deepStrictEqual(takenOf(again, member), takenOf(taken, member))
          // Where it goes is Hearth's to say: the schedule's destination,
          // in that Relay's folder of it.
          const [cataloged, ...rest] = yield* backups()
          assert.lengthOf(rest, 0)
          assert.deepInclude(cataloged, {
            id: backupId,
            reason: "scheduled",
            relay_id: relayId,
            schedule_id: scheduleId,
            storage_id: storageId,
            target_id: server,
          })
          assert.match(
            cataloged?.object_key ?? "",
            new RegExp(
              `^team/kiln/[^/]+/${relayId}/instance/${server}/${backupId}/`
            )
          )
          // The Relay holds a task with a signed upload to that object,
          // under the ID Hearth answered.
          const [task, ...others] = [...relay.tasks.values()]
          assert.lengthOf(others, 0)
          assert.deepInclude(task?.input, {
            backupId,
            kind: "create",
            reason: "scheduled",
            taskId,
          })
          const sent = task?.input as
            | { destination?: { uploadUrl?: string } }
            | undefined
          assert.include(
            sent?.destination?.uploadUrl ?? "",
            cataloged?.object_key ?? "nothing"
          )
          // And it never held the bucket's secret: its schedule says
          // nothing of the bucket, and its task only signs that one upload.
          assert.notInclude(JSON.stringify(relay.schedules), accessKeyId)
          assert.notInclude(
            JSON.stringify([relay.schedules, task]),
            secretAccessKey
          )
        }),
      60_000
    )

    it.effect(
      "takes a stopped batch as one, and Kiln's own backup as the platform's",
      () =>
        Effect.gen(function* () {
          yield* seed
          const members: Array<Member> = [
            { targetId: volume, targetKind: "volume" },
            { targetId: database, targetKind: "database" },
          ]
          const kiln: Member = { targetId: relayId, targetKind: "relay" }

          const batch = yield* ask(relayId, {
            actionId: stoppedToBucket,
            members,
            together: true,
          })
          const own = yield* ask(relayId, { members: [kiln] })
          yield* reachedRelay(batch, members)
          yield* reachedRelay(own, [kiln])

          const cataloged = new Map(
            (yield* backups()).map((backup) => [backup.id, backup])
          )
          // The batch's two are one stopped batch, named by Hearth, to the
          // Relay too, so it takes them in one stopped window.
          const batchId = cataloged.get(takenOf(batch, members[0]!).backupId)
            ?.batch_id
          assert.isString(batchId)
          for (const member of members) {
            const { backupId, taskId } = takenOf(batch, member)
            assert.deepInclude(cataloged.get(backupId), {
              batch_id: batchId,
              consistency: "stopped",
              target_id: member.targetId,
            })
            assert.deepInclude(relay.tasks.get(taskId)?.input, {
              batch: { id: batchId!, size: 2 },
              consistency: "stopped",
            })
          }
          // Kiln is the platform, by this installation's ID, in a batch of
          // nothing.
          assert.deepInclude(cataloged.get(takenOf(own, kiln).backupId), {
            artifact_kind: "platform_bundle",
            batch_id: null,
            target_id: "kiln-test",
            target_kind: "platform",
          })
          assert.strictEqual(cataloged.size, 3)
        }),
      60_000
    )

    it.effect(
      "gives a schedule the backup another took of the same, while that holds what its own would",
      () =>
        Effect.gen(function* () {
          yield* seed
          const weekly: ScheduleDefinition = {
            ...schedule,
            actions: [{ ...schedule.actions[0]!, id: weeklyToBucket }],
            id: weeklyId,
            name: "Weekly",
          }
          const database = yield* Database
          yield* database.transaction("test.schedule", (transaction) =>
            insertSchedule(transaction, weekly, "owner", at)
          )
          const persisted = (yield* Effect.promise(listPersistedRelays)).find(
            ({ id }) => id === relayId
          )
          yield* Effect.promise(async () => {
            await upsertDeployment(weeklyId, relayId, 1, "pending")
            await deployScheduleToRelay(weekly, weekly.targets, persisted)
          })
          const member: Member = { targetId: server, targetKind: "instance" }
          const alone: Member = { targetId: volume, targetKind: "volume" }
          const asWeekly = (asked: Parameters<typeof ask>[1] = {}) =>
            ask(relayId, {
              ...asked,
              actionId: weeklyToBucket,
              scheduleId: weeklyId,
            })

          // Due together, they ask at once: one is taken, for both.
          const [first, second] = yield* Effect.all(
            [ask(relayId), asWeekly()],
            {
              concurrency: "unbounded",
            }
          )
          const { backupId, taskId } = takenOf(first, member)
          assert.deepInclude(takenOf(second, member), { backupId, taskId })
          assert.sameMembers(
            [takenOf(first, member).shared, takenOf(second, member).shared],
            [false, true]
          )
          // Unless the Relay says that one won't do. Either may be first.
          const sharing = takenOf(second, member).shared
            ? asWeekly({ shareNone: true })
            : ask(relayId, { shareNone: true })
          const own = takenOf(yield* sharing, member)
          assert.isFalse(own.shared)
          assert.notStrictEqual(own.backupId, backupId)

          // One of a volume is another's too, whatever that one takes beside.
          const beside = yield* ask(relayId, {
            members: [alone],
            together: true,
          })
          const shared = yield* asWeekly({ members: [alone], together: true })
          assert.strictEqual(
            takenOf(shared, alone).backupId,
            takenOf(beside, alone).backupId
          )

          // Asked again, as by each App that uses it, it's still that one, and
          // what was made beside it still its own.
          const both: Array<Member> = [
            alone,
            { targetId: otherVolume, targetKind: "volume" },
          ]
          const some = yield* asWeekly({ members: both, together: true })
          const again = yield* asWeekly({ members: both, together: true })
          assert.deepStrictEqual(again, some)
          assert.deepStrictEqual(
            both.map((of) => takenOf(again, of).shared),
            [true, false]
          )

          // A night later that one still waits, made to leave out what is now
          // to be kept.
          const later = at + 86_400_000
          yield* ask(relayId, { scheduledAt: later })
          yield* database.execute(
            "test",
            `UPDATE ${databaseTable("backup_policy")} SET updated_at = ?`,
            [Date.now() + 60_000]
          )
          assert.isFalse(
            takenOf(yield* asWeekly({ scheduledAt: later }), member).shared
          )
        }),
      60_000
    )

    it.effect(
      "takes nothing a Relay asks for beyond what its own schedule sends to the bucket",
      () =>
        Effect.gen(function* () {
          yield* seed

          const refused = [
            // Another Relay asks for this Relay's backup.
            yield* ask(otherRelayId),
            // A game server the schedule doesn't back up.
            yield* ask(relayId, {
              members: [{ targetId: otherServer, targetKind: "instance" }],
            }),
            // A step whose backups stay on the Relay.
            yield* ask(relayId, { actionId: toDisk }),
          ]

          assert.isTrue(refused.every(({ taken }) => !taken))
          assert.lengthOf(yield* backups(), 0)
        }),
      60_000
    )

    it.effect(
      "records nothing of a bucket from a backup a Relay says it made itself",
      () =>
        Effect.gen(function* () {
          yield* seed
          // A Relay reports two scheduled backups Hearth never heard of: one
          // in the bucket, at an object of another Relay's, and one on its
          // disk that names the bucket.
          const made = (part: number, destination: Record<string, unknown>) => {
            const backupId = `0000000${part}-0000-4000-8000-000000000001`
            const taskId = `0000000${part}-0000-4000-8000-000000000002`
            relay.tasks.set(taskId, {
              backupId,
              bytesCompleted: 0,
              bytesTotal: null,
              createdAt: at,
              currentArtifactId: null,
              currentPath: null,
              error: null,
              errorCode: null,
              finishedAt: null,
              input: {
                artifactKind: "archive",
                backupId,
                catalog: { name: "Nightly", storageId },
                destination: {
                  artifactId: `0000000${part}-0000-4000-8000-000000000003`,
                  ...destination,
                },
                exclude: [],
                kind: "create",
                maxBytes: null,
                mode: "full",
                reason: "scheduled",
                target: { id: server, kind: "instance" },
                taskId,
              },
              inputRefreshRequired: false,
              kind: "create",
              phase: null,
              result: null,
              startedAt: null,
              status: "queued",
              taskId,
              updatedAt: at,
            })
            return backupId
          }
          made(1, {
            bucket: "kiln-backups",
            endpoint: "https://s3.example.test",
            kind: "s3",
            objectKey: `team/kiln/kiln-test/${otherRelayId}/instance/${otherServer}/x/backup.zip`,
            region: "us-east-1",
          })
          const onDisk = made(2, { kind: "local" })
          const [persisted] = (yield* Effect.promise(
            listPersistedRelays
          )).filter(({ id }) => id === relayId)

          yield* Effect.promise(() => reconcileRelayBackups(persisted!))

          const [cataloged, ...rest] = yield* backups()
          assert.lengthOf(rest, 0)
          assert.deepInclude(cataloged, {
            id: onDisk,
            object_key: null,
            storage_id: null,
          })
          const copies = yield* selectRows<{
            object_key: string | null
            storage_id: string | null
          }>("backup_artifact")
          assert.deepStrictEqual(
            copies.map(({ object_key, storage_id }) => [
              object_key,
              storage_id,
            ]),
            [[null, null]]
          )
          // The one it leaves out isn't news when it is reported again, as
          // the Relay reports it on every pass.
          const inBucket = reported(
            relay.tasks.get("00000001-0000-4000-8000-000000000002")
          )
          assert.isFalse(yield* reconcileBackupTaskEffect(inBucket, relayId))
        }),
      60_000
    )

    it.effect(
      "takes nothing once it would no longer let the backup run",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* destination(false)

          const refused = yield* ask(relayId)

          assert.isFalse(refused.taken)
          assert.lengthOf(yield* backups(), 0)
        }),
      60_000
    )
  })
})

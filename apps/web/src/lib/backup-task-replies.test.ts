import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { relayBackupTaskReportSchema } from "@workspace/contracts"

import type { AuthenticatedUser } from "@/lib/auth-session"

import {
  listDispatchableBackupTasksEffect,
  reconcileBackupTaskEffect,
} from "@/effect/backups"
import { RelayUnavailableError } from "@/effect/errors"
import { disposeAppRuntime, runAppEffect } from "@/effect/runtime"
import {
  dispatchBackupTask,
  reconcileRelayBackups,
} from "@/lib/backup-reconciliation"
import { listPersistedRelays } from "@/lib/relay-registry"
import { cancelBackupHandler } from "@/server/backups.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { relayBackupTaskPage } from "@/test/relay-backup-tasks"
import { insertBackup, insertRelay, insertRows, selectRows } from "@/test/seed"

// Hearth applies a Relay's answer about a task only to the task it asked
// about, and counts a task as arrived only when the Relay holds that task.

const relayId = "1".repeat(12)
const at = Date.UTC(2026, 10, 1)
const first = {
  artifactId: "11111111-1111-4111-8111-1111111111a1",
  backupId: "11111111-1111-4111-8111-111111111111",
  taskId: "11111111-1111-4111-8111-1111111111c1",
}
const second = {
  artifactId: "22222222-2222-4222-8222-2222222222a2",
  backupId: "22222222-2222-4222-8222-222222222222",
  taskId: "22222222-2222-4222-8222-2222222222c2",
}

const createTask = (
  ids: typeof first,
  status: "cancelled" | "queued",
  kind: "create" | "delete" = "create"
) => ({
  backupId: ids.backupId,
  bytesCompleted: 0,
  bytesTotal: null,
  createdAt: at,
  error: status === "cancelled" ? "Cancelled" : null,
  finishedAt: status === "cancelled" ? at + 1 : null,
  input:
    kind === "create"
      ? {
          artifactKind: "archive",
          backupId: ids.backupId,
          destination: { artifactId: ids.artifactId, kind: "local" },
          exclude: [],
          kind: "create",
          maxBytes: null,
          mode: "full",
          reason: "manual",
          target: { id: "instance-one", kind: "instance" },
          taskId: ids.taskId,
        }
      : {
          backupId: ids.backupId,
          destination: { artifactId: ids.artifactId, kind: "local" },
          kind: "delete",
          target: { id: "instance-one", kind: "instance" },
          taskId: ids.taskId,
        },
  inputRefreshRequired: false,
  kind,
  result: null,
  startedAt: status === "cancelled" ? at : null,
  status,
  taskId: ids.taskId,
  updatedAt: at + 1,
})

// The same create, finished.
const succeeded = (ids: typeof first) => ({
  ...createTask(ids, "queued"),
  bytesCompleted: 2048,
  bytesTotal: 2048,
  finishedAt: at + 1,
  result: {
    artifacts: [
      { artifactId: ids.artifactId, error: null, status: "available" },
    ],
    bytes: 2048,
    checksumSha256: "a".repeat(64),
    filename: `${ids.backupId}.zip`,
    warnings: [],
  },
  startedAt: at,
  status: "succeeded",
})

const admin: AuthenticatedUser = {
  id: "admin-one",
  name: "Admin",
  email: "admin@example.test",
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  isDevelopmentBypass: false,
  role: "admin",
  status: "enabled",
  twoFactorEnabled: false,
}

// The Relay, the one boundary: each test says how it answers.
const relay = vi.hoisted(() => ({
  answer: (_operation: string, _payload: unknown): unknown => null,
}))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (_relay: unknown, operation: string, payload: unknown) =>
    relay.answer(operation, payload),
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

afterAll(() => {
  vi.useRealTimers()
  return disposeAppRuntime()
})

// Two manual backups on the Relay, each with its create.
const seed = (status: "queued" | "running") =>
  Effect.gen(function* () {
    // Hearth goes over a Relay's backups again a second after a pass, which
    // here would be during another test, so the clock that starts those
    // stands still.
    if (!vi.isFakeTimers()) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    }
    yield* resetDatabase
    yield* insertRelay(relayId, { enabled: 1 })
    for (const [index, ids] of [first, second].entries()) {
      yield* insertBackup(ids.backupId, { relay_id: relayId, status })
      yield* insertRows("backup_artifact", {
        id: ids.artifactId,
        backup_id: ids.backupId,
        destination_key: "local",
        status,
        created_at: at + index,
        updated_at: at + index,
      })
      yield* insertRows("backup_task", {
        id: ids.taskId,
        backup_id: ids.backupId,
        task_kind: "create",
        status,
        created_at: at + index,
        updated_at: at + index,
      })
    }
    return (yield* Effect.promise(listPersistedRelays))[0]!
  })

describeMysql("A Relay's answer about a backup task", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "to a cancel is not taken as cancelled once Hearth has the create's success",
      () =>
        Effect.gen(function* () {
          yield* seed("running")
          // The create finishes, and a pass accepts its success, while the
          // cancel is on its way; the Relay then answers cancelled.
          relay.answer = async (operation) => {
            if (operation !== "backup.task.cancel") {
              throw new Error(`Unexpected Relay request ${operation}`)
            }
            await runAppEffect(
              "test.success",
              reconcileBackupTaskEffect(
                relayBackupTaskReportSchema.parse(succeeded(first)),
                relayId
              )
            )
            return { ...createTask(first, "cancelled"), updatedAt: at + 5 }
          }

          const outcome = yield* Effect.promise(() =>
            cancelBackupHandler(
              admin,
              { backupId: first.backupId },
              admin.id
            ).then(
              () => "cancelled",
              () => "refused"
            )
          )

          assert.strictEqual(outcome, "refused")
          assert.strictEqual((yield* states)[first.backupId], "available")
        })
    )
  })
})

const states = Effect.map(
  selectRows<{ id: string; status: string }>("backup"),
  (rows): Record<string, string> =>
    Object.fromEntries(rows.map(({ id, status }) => [id, status]))
)

const cancelFirst = Effect.promise(() =>
  cancelBackupHandler(admin, { backupId: first.backupId }, admin.id)
)

describeMysql("A pass over a Relay's backups", () => {
  layer(TestDatabase)((it) => {
    // Someone's running backup can be cancelled for one that waits there.
    it.effect("answers only those the Relay has, however well it ends", () =>
      Effect.gen(function* () {
        const persisted = yield* seed("queued")
        const pass = Effect.promise(() => reconcileRelayBackups(persisted))
        let sends = false
        relay.answer = (operation, payload) => {
          if (operation === "backup.task.list") {
            return relayBackupTaskPage([createTask(first, "queued")], payload)
          }
          if (operation === "backup.task.enqueue" && sends) {
            return createTask(second, "queued")
          }
          throw new Error("It was lost on the way")
        }

        assert.deepStrictEqual([...(yield* pass)], [first.backupId])
        sends = true
        assert.sameMembers(
          [...(yield* pass)],
          [first.backupId, second.backupId]
        )
      })
    )

    it.effect("says one cancelled before it was sent isn't there", () =>
      Effect.gen(function* () {
        const persisted = yield* seed("queued")
        const tasks = (yield* listDispatchableBackupTasksEffect(
          relayId
        )).filter((task) => task.kind !== "undispatchable")
        relay.answer = () => null
        yield* cancelFirst
        relay.answer = (_operation, payload) =>
          createTask(
            (payload as { taskId: string }).taskId === first.taskId
              ? first
              : second,
            "queued"
          )

        const there = yield* Effect.promise(() =>
          Promise.all(tasks.map((task) => dispatchBackupTask(persisted, task)))
        )
        assert.deepStrictEqual(
          new Map(tasks.map(({ backupId }, index) => [backupId, there[index]])),
          new Map([
            [first.backupId, false],
            [second.backupId, true],
          ])
        )
      })
    )
  })
})

// A Relay that holds `held`, and stops what it's told to.
const holding = (
  held: Array<ReturnType<typeof createTask> | ReturnType<typeof succeeded>>
) => {
  const stopped: Array<string> = []
  relay.answer = (operation, payload) => {
    if (operation === "backup.task.list") {
      return relayBackupTaskPage(held, payload)
    }
    if (operation === "backup.task.cancel") {
      const { taskId } = payload as { taskId: string }
      stopped.push(taskId)
      return { ...createTask(first, "cancelled"), updatedAt: at + 5 }
    }
    throw new Error(`Unexpected Relay request ${operation}`)
  }
  return stopped
}

const awayRelay = (operation: string) => {
  throw RelayUnavailableError.make({
    message: `The Relay is away: ${operation}`,
  })
}

describeMysql("Cancelling a backup its Relay can't be asked about", () => {
  layer(TestDatabase)((it) => {
    it.effect("ends one the Relay never received", () =>
      Effect.gen(function* () {
        const persisted = yield* seed("queued")
        relay.answer = () => null

        yield* cancelFirst

        assert.strictEqual((yield* states)[first.backupId], "failed")
        // And it isn't sent once the Relay is asked what it holds.
        holding([createTask(second, "queued")])
        yield* Effect.promise(() => reconcileRelayBackups(persisted))
        assert.strictEqual((yield* states)[first.backupId], "failed")
      })
    )

    it.effect("ends it while the Relay is away, which stops it once back", () =>
      Effect.gen(function* () {
        const persisted = yield* seed("queued")
        relay.answer = awayRelay

        const answer = yield* cancelFirst

        assert.isFalse(answer.relayAccepted)
        assert.strictEqual((yield* states)[first.backupId], "failed")

        // Back, the Relay had received it before it went away.
        const stopped = holding([
          createTask(first, "queued"),
          createTask(second, "queued"),
        ])
        yield* Effect.promise(() => reconcileRelayBackups(persisted))

        assert.deepStrictEqual(stopped, [first.taskId])
        assert.deepStrictEqual(yield* states, {
          [first.backupId]: "failed",
          [second.backupId]: "queued",
        })
      })
    )

    it.effect("isn't undone by a pass that had already listed it to send", () =>
      Effect.gen(function* () {
        const persisted = yield* seed("queued")
        const sent: Array<string> = []
        // The Relay has neither. The other is cancelled as the first is sent.
        relay.answer = async (operation, payload) => {
          if (operation === "backup.task.list") {
            return relayBackupTaskPage([], payload)
          }
          if (operation === "backup.task.cancel") return null
          if (operation === "backup.task.enqueue") {
            const { taskId } = payload as { taskId: string }
            sent.push(taskId)
            if (taskId === first.taskId) {
              await cancelBackupHandler(
                admin,
                { backupId: second.backupId },
                admin.id
              )
            }
            return createTask(taskId === first.taskId ? first : second, "queued")
          }
          throw new Error(`Unexpected Relay request ${operation}`)
        }

        yield* Effect.promise(() => reconcileRelayBackups(persisted))

        assert.deepStrictEqual(sent, [first.taskId])
        assert.strictEqual((yield* states)[second.backupId], "failed")
      })
    )

    // Its data is there and whole; losing track of it would leave files no
    // one could restore or delete.
    it.effect("keeps one the Relay had finished before it was cancelled", () =>
      Effect.gen(function* () {
        const persisted = yield* seed("running")
        relay.answer = awayRelay
        yield* cancelFirst

        holding([succeeded(first), createTask(second, "queued")])
        yield* Effect.promise(() => reconcileRelayBackups(persisted))

        assert.strictEqual((yield* states)[first.backupId], "available")
      })
    )

    it.effect("changes nothing when the Relay refuses", () =>
      Effect.gen(function* () {
        yield* seed("running")
        relay.answer = () => {
          throw RelayUnavailableError.make({
            code: "relay_paused",
            message: "This Relay is paused",
          })
        }

        const outcome = yield* Effect.promise(() =>
          cancelBackupHandler(
            admin,
            { backupId: first.backupId },
            admin.id
          ).then(
            () => "cancelled",
            () => "refused"
          )
        )

        assert.strictEqual(outcome, "refused")
        assert.strictEqual((yield* states)[first.backupId], "running")
      })
    )
  })
})

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { relayBackupTaskReportSchema } from "@workspace/contracts"

import type { AuthenticatedUser } from "@/lib/auth-session"

import { reconcileBackupTaskEffect } from "@/effect/backups"
import { disposeAppRuntime, runAppEffect } from "@/effect/runtime"
import { listPersistedRelays } from "@/lib/relay-registry"
import { cancelBackupHandler } from "@/server/backups.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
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

afterAll(() => disposeAppRuntime())

// Two manual backups on the Relay, each with its create.
const seed = (status: "queued" | "running") =>
  Effect.gen(function* () {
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
                relayBackupTaskReportSchema.parse({
                  ...createTask(first, "queued"),
                  bytesCompleted: 2048,
                  bytesTotal: 2048,
                  finishedAt: at + 1,
                  result: {
                    artifacts: [
                      {
                        artifactId: first.artifactId,
                        error: null,
                        status: "available",
                      },
                    ],
                    bytes: 2048,
                    checksumSha256: "a".repeat(64),
                    filename: `${first.backupId}.zip`,
                    warnings: [],
                  },
                  startedAt: at,
                  status: "succeeded",
                }),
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
          const backups = yield* selectRows<{ id: string; status: string }>(
            "backup"
          )
          assert.strictEqual(
            backups.find(({ id }) => id === first.backupId)?.status,
            "available"
          )
        })
    )
  })
})

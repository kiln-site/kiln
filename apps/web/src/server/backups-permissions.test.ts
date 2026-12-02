import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  relayInstanceSchema,
  relaySnapshotSchema,
} from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { AccessPermission } from "@/lib/permissions"
import {
  copyBackupToDestinationHandler,
  restoreInstanceBackupHandler,
  updateBackupLimitsHandler,
} from "@/server/backups.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackup,
  insertBackupStorage,
  insertGrant,
  insertRelay,
  insertRows,
  selectRows,
} from "@/test/seed"
import { testBrick } from "@/test/bricks"
import { stopScheduleDeliveries } from "@/server/schedule-deployment.server"

// The Relay is the only network boundary these handlers cross: it answers
// snapshots and is offline for everything else, so dispatch never succeeds.
const relay = vi.hoisted(() => ({ snapshot: undefined as unknown }))
vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (_relay: unknown, operation: string) => {
    if (operation === "relay.snapshot") return relay.snapshot
    throw new Error("Relay is offline")
  },
}))
// Queued copies are streamed to S3 by a background worker; these tests stop
// at the queue.
vi.mock("@/lib/backup-copy", () => ({
  scheduleBackupCopyProcessing: () => undefined,
}))

// Schedule sends a test set off in the background finish before the
// database closes.
afterAll(async () => {
  await stopScheduleDeliveries()
  await disposeAppRuntime()
})

const at = Date.UTC(2026, 0, 1)
const relayId = "1".repeat(12)
const instanceId = "a".repeat(12)

const user: AuthenticatedUser = {
  email: "member@example.test",
  emailVerified: true,
  emailVerifiedAt: new Date(at).toISOString(),
  id: "member",
  isDevelopmentBypass: false,
  name: "Member",
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
}

const instance = relayInstanceSchema.parse({
  id: instanceId,
  name: "Survival",
  service: "server",
  directory: "/data/server",
  containerId: "container",
  desiredState: "stopped",
  observedState: "stopped",
  status: "stopped",
  game: "Minecraft",
  implementation: "paper",
  javaVersion: "21",
  version: "1.21",
  connectAddress: "play.example.test:25565",
  brickSource: testBrick.source,
  variables: {},
  limits: { diskBytes: 1024 ** 3, memoryBytes: 1024 ** 3 },
})

relay.snapshot = relaySnapshotSchema.parse({
  instances: [instance],
  node: {
    id: relayId,
    name: "Relay",
    version: "test",
    platform: "linux",
    arch: "arm64",
    connectedAt: new Date(at).toISOString(),
    cpu: { cores: 4, loadPercent: 0 },
    memory: { totalBytes: 8 * 1024 ** 3, usedBytes: 0 },
    storage: { totalBytes: 20 * 1024 ** 3, usedBytes: 0 },
    docker: { available: true, version: "test" },
  },
})

const grant = (
  resourceId: string,
  permissions: ReadonlyArray<AccessPermission>,
  onRelay = relayId
) =>
  Effect.gen(function* () {
    const id = randomUUID()
    yield* insertGrant({
      id,
      userId: user.id,
      relayId: onRelay,
      resourceType: "instance",
      resourceId,
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: id,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
  })

// A finished archive of the instance, kept on the Relay's disk.
const archive = {
  filename: "survival.zip",
  bytes: 1024,
  checksum_sha256: "0".repeat(64),
}
const seedBackup = Effect.gen(function* () {
  const backupId = randomUUID()
  yield* insertBackup(backupId, {
    relay_id: relayId,
    target_id: instanceId,
    ...archive,
  })
  yield* insertRows("backup_artifact", {
    id: randomUUID(),
    backup_id: backupId,
    destination_key: "local",
    status: "available",
    ...archive,
    created_at: at,
    updated_at: at,
  })
  yield* insertRows("backup_task", {
    id: randomUUID(),
    backup_id: backupId,
    task_kind: "create",
    status: "succeeded",
    created_at: at,
    updated_at: at,
  })
  return backupId
})

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId)
  const teamStorageId = randomUUID()
  const personalStorageId = randomUUID()
  yield* insertBackupStorage(teamStorageId)
  yield* insertBackupStorage(personalStorageId, { owner_user_id: user.id })
  return { personalStorageId, teamStorageId }
})

const rejection = (run: () => Promise<unknown>) =>
  Effect.tryPromise({ try: run, catch: (error) => error as Error }).pipe(
    Effect.flip,
    Effect.map((error) => error.message)
  )

const count = (table: string) =>
  selectRows(table).pipe(Effect.map((rows) => rows.length))

describeMysql("backup authorization", () => {
  layer(TestDatabase)((it) => {
    it.effect("copying a backup needs download, not create", () =>
      Effect.gen(function* () {
        const { teamStorageId } = yield* seed
        const backupId = yield* seedBackup
        yield* grant(instanceId, ["backup.create", "backup.read"])

        const message = yield* rejection(() =>
          copyBackupToDestinationHandler(user, {
            backupId,
            storageId: teamStorageId,
          })
        )

        assert.include(message, "permission to copy")
        assert.strictEqual(yield* count("backup_copy_task"), 0)
      })
    )

    it.effect("restore queues a Relay-local safety backup first", () =>
      Effect.gen(function* () {
        yield* seed
        const backupId = yield* seedBackup
        yield* grant(instanceId, ["backup.restore", "backup.create"])

        const result = yield* Effect.promise(() =>
          restoreInstanceBackupHandler(
            user,
            { backupId, safetyBackup: true },
            user.id
          )
        )

        const tasks = yield* selectRows<{
          id: string
          backup_id: string
          task_kind: string
          depends_on_task_id: string | null
        }>("backup_task")
        const restore = tasks.find((task) => task.id === result.restoreTaskId)
        const safety = tasks.find(
          (task) => task.backup_id === result.safetyBackupId
        )
        assert.strictEqual(restore?.backup_id, backupId)
        assert.strictEqual(restore?.task_kind, "restore")
        assert.strictEqual(safety?.task_kind, "create")
        assert.strictEqual(restore?.depends_on_task_id, safety?.id)
        const artifacts = yield* selectRows<{
          backup_id: string
          storage_id: string | null
        }>("backup_artifact")
        assert.deepStrictEqual(
          artifacts
            .filter((artifact) => artifact.backup_id === result.safetyBackupId)
            .map((artifact) => artifact.storage_id),
          [null]
        )
      })
    )

    it.effect(
      "restoring into another server copies the backup there: it takes download on the backup and restore on that server",
      () =>
        Effect.gen(function* () {
          yield* seed
          // The backup's own server is gone; another is restored into.
          const backupId = yield* seedBackup
          const otherId = "b".repeat(12)
          relay.snapshot = relaySnapshotSchema.parse({
            ...(relay.snapshot as object),
            instances: [{ ...instance, id: otherId }],
          })
          const restoreElsewhere = () =>
            restoreInstanceBackupHandler(
              user,
              {
                backupId,
                safetyBackup: true,
                targetId: otherId,
              },
              user.id
            )

          // Restoring the backup isn't enough to copy its data elsewhere.
          yield* grant(instanceId, ["backup.restore"])
          yield* grant(otherId, ["backup.restore", "backup.create"])
          assert.include(
            yield* rejection(restoreElsewhere),
            "permission to download"
          )
          // Nor is downloading it, without restoring the other server.
          yield* seed
          const second = yield* seedBackup
          const restoreSecond = () =>
            restoreInstanceBackupHandler(
              user,
              {
                backupId: second,
                safetyBackup: true,
                targetId: otherId,
              },
              user.id
            )
          yield* grant(instanceId, ["backup.download"])
          yield* grant(otherId, ["backup.create"])
          assert.include(yield* rejection(restoreSecond), "permission")
          assert.strictEqual(yield* count("backup_task"), 1)

          yield* seed
          const third = yield* seedBackup
          yield* grant(instanceId, ["backup.download"])
          yield* grant(otherId, ["backup.create", "backup.restore"])
          const result = yield* Effect.promise(() =>
            restoreInstanceBackupHandler(
              user,
              {
                backupId: third,
                safetyBackup: true,
                targetId: otherId,
              },
              user.id
            )
          )
          const tasks = yield* selectRows<{
            id: string
            target_id: string | null
          }>("backup_task")
          assert.strictEqual(
            tasks.find((task) => task.id === result.restoreTaskId)?.target_id,
            otherId
          )
          // The safety backup is of the server restored into.
          const backups = yield* selectRows<{ id: string; target_id: string }>(
            "backup"
          )
          assert.strictEqual(
            backups.find((backup) => backup.id === result.safetyBackupId)
              ?.target_id,
            otherId
          )
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              relay.snapshot = relaySnapshotSchema.parse({
                ...(relay.snapshot as object),
                instances: [instance],
              })
            })
          )
        )
    )

    it.effect(
      "restoring onto another Relay takes restore on the server there, and a backup in a bucket",
      () =>
        Effect.gen(function* () {
          const otherRelay = "2".repeat(12)
          const otherId = "b".repeat(12)
          const { teamStorageId } = yield* seed
          yield* insertRelay(otherRelay)
          const backupId = yield* seedBackup
          relay.snapshot = relaySnapshotSchema.parse({
            ...(relay.snapshot as object),
            instances: [{ ...instance, id: otherId }],
          })
          const restore = () =>
            restoreInstanceBackupHandler(
              user,
              {
                backupId,
                relayId: otherRelay,
                safetyBackup: false,
                targetId: otherId,
              },
              user.id
            )

          // The same server's ID on the backup's own Relay isn't that one.
          yield* grant(instanceId, ["backup.download"])
          yield* grant(otherId, ["backup.restore"])
          assert.include(yield* rejection(restore), "permission")
          yield* grant(otherId, ["backup.restore"], otherRelay)
          assert.include(yield* rejection(restore), "kept in a bucket")
          assert.strictEqual(yield* count("backup"), 1)

          yield* insertRows("backup_artifact", {
            id: randomUUID(),
            backup_id: backupId,
            destination_key: teamStorageId,
            object_key: "kiln/survival.zip",
            storage_id: teamStorageId,
            status: "available",
            ...archive,
            created_at: at,
            updated_at: at,
          })
          const result = yield* Effect.promise(restore)
          const tasks = yield* selectRows<{ backup_id: string; id: string }>(
            "backup_task"
          )
          const queued = tasks.find(({ id }) => id === result.restoreTaskId)
          const backups = yield* selectRows<{ id: string; relay_id: string }>(
            "backup"
          )
          // That Relay's own task, of its server's link to the backup.
          assert.strictEqual(
            backups.find(({ id }) => id === queued?.backup_id)?.relay_id,
            otherRelay
          )
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              relay.snapshot = relaySnapshotSchema.parse({
                ...(relay.snapshot as object),
                instances: [instance],
              })
            })
          )
        )
    )

    it.effect(
      "setting a server's retention needs backup.delete there, as it deletes backups",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* grant(instanceId, ["backup.create"])
          const retention = {
            quantityLimit: 3,
            relayId,
            retentionDays: null,
            scope: "user" as const,
            sizeLimitBytes: null,
            target: { id: instanceId, kind: "instance" as const },
          }

          const message = yield* rejection(() =>
            updateBackupLimitsHandler(user, retention)
          )
          assert.include(message, "permission")
          assert.strictEqual(yield* count("backup_policy"), 0)

          yield* seed
          yield* grant(instanceId, ["backup.create", "backup.delete"])
          yield* Effect.promise(() =>
            updateBackupLimitsHandler(user, retention)
          )
          const [policy] = yield* selectRows<{ quantity_limit: number }>(
            "backup_policy"
          )
          assert.strictEqual(policy?.quantity_limit, 3)
        })
    )
  })
})

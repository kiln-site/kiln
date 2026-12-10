import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"

import { relayBackupTaskReportSchema } from "@workspace/contracts"

import {
  reconcileBackupTaskEffect,
  reserveBackupDeleteEffect,
} from "@/effect/backups"
import {
  readInstallationUsageEffect,
  recordInstallationMilestonesEffect,
} from "@/effect/installation-usage"
import { databaseTableName } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackup,
  insertInstance,
  insertRelay,
  insertRows,
  selectRows,
} from "@/test/seed"

const now = Date.UTC(2026, 11, 9, 12)

const recordedMilestones = Effect.gen(function* () {
  const usage = yield* readInstallationUsageEffect()
  return yield* recordInstallationMilestonesEffect(usage.milestones)
})

describeMysql("installation usage milestones", () => {
  layer(TestDatabase)((it) => {
    it.effect("keeps a milestone reached after what showed it is gone", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* TestClock.setTime(now)
        yield* insertRelay("a00000000001", { last_connected_at: now })
        yield* insertRelay("a00000000002", { last_connected_at: now })
        yield* insertInstance("a00000000001", "b00000000001")

        const reached = yield* recordedMilestones
        assert.isTrue(reached.second_relay_joined)
        assert.isTrue(reached.first_instance_created)

        const sql = yield* SqlClient.SqlClient
        yield* sql`DELETE FROM ${sql(databaseTableName("instance"))}`
        yield* sql`DELETE FROM ${sql(databaseTableName("relay"))}
                    WHERE id = 'a00000000002'`
        const usage = yield* readInstallationUsageEffect()
        assert.isFalse(usage.milestones.second_relay_joined)
        assert.isFalse(usage.milestones.first_instance_created)

        const kept = yield* recordInstallationMilestonesEffect(usage.milestones)
        assert.isTrue(kept.second_relay_joined)
        assert.isTrue(kept.first_instance_created)
        assert.isTrue(kept.relay_connected)
        assert.isFalse(kept.first_backup_completed)
      })
    )

    it.effect("doesn't count a game server whose creation never finished", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* TestClock.setTime(now)
        yield* insertRelay("a00000000001", { last_connected_at: now })
        yield* insertInstance("a00000000001", "b00000000001", {
          provisioning_reserved_until: now + 60_000,
        })

        const reached = yield* recordedMilestones
        assert.isTrue(reached.relay_connected)
        assert.isFalse(reached.first_instance_created)
      })
    )

    it.effect("doesn't count a backup that failed, even once deleted", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* TestClock.setTime(now)
        const relayId = "relay-one"
        const backupId = "11111111-1111-4111-8111-111111111111"
        const createTaskId = "11111111-1111-4111-8111-1111111111c1"
        const deleteTaskId = "11111111-1111-4111-8111-1111111111d1"
        const target = { id: "instance-one", kind: "instance" as const }
        yield* insertBackup(backupId, { relay_id: relayId, status: "running" })
        yield* insertRows("backup_artifact", {
          id: "11111111-1111-4111-8111-1111111111a1",
          backup_id: backupId,
          destination_key: "local",
          status: "running",
          created_at: now,
          updated_at: now,
        })
        yield* insertRows("backup_task", {
          id: createTaskId,
          backup_id: backupId,
          task_kind: "create",
          status: "running",
          created_at: now,
          updated_at: now,
        })
        const report = (fields: Record<string, unknown>) =>
          relayBackupTaskReportSchema.parse({
            backupId,
            bytesCompleted: 0,
            bytesTotal: null,
            createdAt: now,
            finishedAt: now + 1,
            inputRefreshRequired: false,
            result: null,
            startedAt: now,
            updatedAt: now + 1,
            ...fields,
          })

        yield* reconcileBackupTaskEffect(
          report({
            error: "The Relay's disk is full",
            input: {
              artifactKind: "archive",
              backupId,
              destination: { kind: "local" },
              exclude: [],
              kind: "create",
              maxBytes: null,
              mode: "full",
              reason: "manual",
              target,
              taskId: createTaskId,
            },
            kind: "create",
            status: "failed",
            taskId: createTaskId,
          }),
          relayId
        )
        yield* reserveBackupDeleteEffect({
          backupId,
          requestedBy: "user-one",
          taskId: deleteTaskId,
        })
        yield* reconcileBackupTaskEffect(
          report({
            error: null,
            input: {
              backupId,
              destination: { kind: "local" },
              kind: "delete",
              target,
              taskId: deleteTaskId,
            },
            kind: "delete",
            result: { warnings: [] },
            status: "succeeded",
            taskId: deleteTaskId,
          }),
          relayId
        )
        const [backup] = yield* selectRows<{ status: string }>("backup")
        assert.strictEqual(backup?.status, "deleted")
        assert.isFalse((yield* recordedMilestones).first_backup_completed)

        yield* insertBackup("22222222-2222-4222-8222-222222222222", {
          relay_id: relayId,
          status: "available",
        })
        assert.isTrue((yield* recordedMilestones).first_backup_completed)
      })
    )
  })
})

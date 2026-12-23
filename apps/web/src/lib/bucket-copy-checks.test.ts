import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { relayBackupTaskReportSchema } from "@workspace/contracts"

import { saveBackupStorageEffect } from "@/backups/destinations/s3"
import { reconcileBackupTaskEffect } from "@/effect/backups"
import { finalBackupStateEffect } from "@/effect/resource-deletions"
import { disposeAppRuntime } from "@/effect/runtime"
import { checkBucketCopiesEffect } from "@/lib/bucket-copy-checks.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertBackup, insertRelay, insertRows } from "@/test/seed"

// The bucket is the one boundary: how much it holds of the copy, if any.
const bucket = vi.hoisted(() => ({ held: null as number | null }))
vi.mock("@/backups/destinations/s3/client", async (importOriginal) => {
  const { Effect: E } = await import("effect")
  return {
    ...(await importOriginal<
      typeof import("@/backups/destinations/s3/client")
    >()),
    headS3BackupObject: () =>
      E.sync(() =>
        bucket.held === null
          ? { kind: "missing" as const }
          : { bytes: bucket.held, kind: "found" as const }
      ),
  }
})
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
// A destination's keys are kept encrypted.
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"s".repeat(32)}`)

afterAll(() => disposeAppRuntime())

const now = Date.UTC(2026, 10, 1)
const relayId = "a".repeat(12)
const storageId = "d".repeat(12)
const target = { id: "c".repeat(12), kind: "instance" as const }
const uploaded = 2048
const backupId = "11111111-1111-4111-8111-111111111111"
const artifactId = "11111111-1111-4111-8111-1111111111a1"
const taskId = "11111111-1111-4111-8111-1111111111c1"
const objectKey = `team/kiln/kiln-test/${relayId}/instance/${target.id}/${backupId}/archive.zip`

// A full backup its Relay reports made, and uploaded to the bucket.
const seedReported = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(now)
  yield* insertRelay(relayId, { enabled: 1 })
  yield* saveBackupStorageEffect({
    accessKeyId: "AKIAKILNTESTKEY",
    allowPrivateNetwork: false,
    bucket: "kiln-backups",
    enabled: true,
    endpoint: "https://s3.example.test",
    forcePathStyle: false,
    id: storageId,
    name: "Team",
    objectPrefix: "team",
    ownerUserId: null,
    region: "us-east-1",
    secretAccessKey: "kiln-test-secret-access-key",
  })
  yield* insertBackup(backupId, {
    backup_mode: "full",
    object_key: objectKey,
    relay_id: relayId,
    status: "running",
    storage_id: storageId,
    target_id: target.id,
  })
  yield* insertRows("backup_artifact", {
    id: artifactId,
    backup_id: backupId,
    destination_key: storageId,
    object_key: objectKey,
    status: "running",
    storage_id: storageId,
    created_at: now,
    updated_at: now,
  })
  yield* insertRows("backup_task", {
    id: taskId,
    backup_id: backupId,
    task_kind: "create",
    status: "running",
    created_at: now,
    updated_at: now,
  })
  const report = relayBackupTaskReportSchema.parse({
    backupId,
    bytesCompleted: uploaded,
    bytesTotal: uploaded,
    createdAt: now,
    error: null,
    finishedAt: now + 1,
    input: {
      artifactKind: "archive",
      backupId,
      destination: { artifactId, kind: "s3", objectKey },
      exclude: [],
      kind: "create",
      maxBytes: null,
      mode: "full",
      reason: "manual",
      target,
      taskId,
    },
    inputRefreshRequired: false,
    kind: "create",
    result: {
      artifacts: [{ artifactId, error: null, status: "available" }],
      bytes: uploaded,
      checksumSha256: "a".repeat(64),
      filename: `${backupId}.zip`,
      warnings: [],
    },
    startedAt: now,
    status: "succeeded",
    taskId,
    updatedAt: now + 1,
  })
  yield* reconcileBackupTaskEffect(report, relayId)
})

const finalBackup = Effect.map(
  finalBackupStateEffect(backupId),
  ({ state }) => state
)

describeMysql("A final backup in a bucket", () => {
  layer(TestDatabase)((it) => {
    // What it was made of is deleted for good once it counts.
    it.effect("counts only once Hearth has seen the whole of it there", () =>
      Effect.gen(function* () {
        for (const [held, state] of [
          [null, "failed"],
          [uploaded - 1, "failed"],
          [uploaded, "available"],
        ] as const) {
          yield* seedReported
          // Its Relay's word alone lets nothing be deleted.
          assert.strictEqual(yield* finalBackup, "running")

          bucket.held = held
          yield* checkBucketCopiesEffect()

          assert.strictEqual(yield* finalBackup, state)
        }
      })
    )
  })
})

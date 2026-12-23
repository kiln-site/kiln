import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import {
  deleteBackupStorageEffect,
  saveBackupStorageEffect,
} from "@/backups/destinations/s3"
import { BackupStorageError } from "@/effect/errors"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertBackup, insertRelay, insertRows, selectRows } from "@/test/seed"

import { deleteS3BackupPrefix } from "./client"

// S3 itself is the boundary: prefix purges are recorded instead of sent.
vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>()
  return { ...actual, deleteS3BackupPrefix: vi.fn(() => Effect.void) }
})

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

const now = Date.UTC(2026, 0, 1)
const storageId = "11111111-1111-4111-8111-111111111111"
const repositoryPrefix =
  "team/kiln/kiln.dev/relay-one/restic/instance/instance-one/repo-one"

const purge = vi.mocked(deleteS3BackupPrefix)

// A destination saved through production code, so its credentials are
// really encrypted.
const seedStorage = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(now)
  purge.mockClear()
  purge.mockImplementation(() => Effect.void)
  yield* saveBackupStorageEffect({
    accessKeyId: "AKIAEXAMPLE",
    allowPrivateNetwork: true,
    bucket: "kiln-backups",
    enabled: true,
    endpoint: "https://s3.example.com",
    forcePathStyle: true,
    id: storageId,
    name: "minio",
    objectPrefix: "team",
    ownerUserId: null,
    region: "us-east-1",
    secretAccessKey: "s3-secret",
  })
})

const insertRepository = (id: string, row: Record<string, string> = {}) =>
  insertRows("backup_repository", {
    id,
    relay_id: "relay-one",
    target_kind: "instance",
    target_id: "instance-one",
    storage_id: storageId,
    storage_key: storageId,
    object_prefix: repositoryPrefix,
    password_ciphertext: "repository-password",
    created_at: now,
    ...row,
  })

const storageRow = Effect.map(
  selectRows<{ deleting: number }>("backup_storage"),
  (rows) => rows[0]
)

describeMysql("backup storage deletion", () => {
  layer(TestDatabase)((it) => {
    it.effect("refuses destinations that still hold copies of backups", () =>
      Effect.gen(function* () {
        yield* seedStorage
        yield* insertBackup("local-backup")
        yield* insertRows("backup_artifact", {
          id: "artifact-one",
          backup_id: "local-backup",
          destination_key: storageId,
          storage_id: storageId,
          status: "available",
          created_at: now,
          updated_at: now,
        })

        const failure = yield* Effect.flip(deleteBackupStorageEffect(storageId))

        assert.instanceOf(failure, BackupStorageError)
        assert.strictEqual(
          (failure as BackupStorageError).code,
          "storage_in_use"
        )
        assert.strictEqual((yield* storageRow)?.deleting, 0)
        assert.strictEqual(purge.mock.calls.length, 0)
      })
    )

    it.effect(
      "purges a paired Relay's repositories and leaves a removed one's files",
      () =>
        Effect.gen(function* () {
          yield* seedStorage
          yield* insertRelay("relay-one")
          yield* insertRepository("repo-one")
          yield* insertRepository("repo-gone", {
            relay_id: "relay-gone",
            object_prefix: "team/kiln/kiln.dev/relay-gone/restic/instance/x/y",
          })

          yield* deleteBackupStorageEffect(storageId)

          assert.deepStrictEqual(
            purge.mock.calls.map(([, prefix]) => prefix),
            [repositoryPrefix]
          )
          assert.isUndefined(yield* storageRow)
        })
    )
  })
})

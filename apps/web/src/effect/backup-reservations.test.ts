import { randomUUID } from "node:crypto"

import { afterEach, assert, beforeEach, layer } from "@effect/vitest"
import { Effect } from "effect"
import { vi } from "vite-plus/test"

import {
  reserveBackupBatchEffect,
  type BackupCreateReservation,
} from "@/effect/backups"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackupStorage,
  insertRelay,
  insertUser,
  selectRows,
} from "@/test/seed"

const relayId = "1".repeat(12)
const storageId = "11111111-1111-4111-8111-111111111111"
const userId = "member"

beforeEach(() => {
  vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
  vi.stubEnv("KILN_INSTALLATION_ID", "kiln.dev")
})

afterEach(() => {
  vi.unstubAllEnvs()
})

const reservation = (
  targetId: string,
  input: Partial<BackupCreateReservation> = {}
): BackupCreateReservation => ({
  artifactKind: "archive",
  backupId: randomUUID(),
  createdBy: userId,
  exclude: [],
  name: "Backup",
  relayId,
  requestedMaxBytes: null,
  storageIds: [null],
  targetId,
  targetKind: "instance",
  taskId: randomUUID(),
  ...input,
})

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertUser(userId)
  yield* insertRelay(relayId)
  yield* insertBackupStorage(storageId, { owner_user_id: userId })
})

describeMysql("Backup reservations made at once", () => {
  layer(TestDatabase)((it) => {
    // Each locks its target's policy row. When the first step took a shared
    // lock, reservations of one target waited on each other, and the
    // database ended all but one of them.
    it.effect("are all taken when they back up one target", () =>
      Effect.gen(function* () {
        yield* seed
        for (let round = 0; round < 5; round += 1) {
          yield* Effect.forEach(
            Array.from({ length: 12 }, () => reservation("a".repeat(12))),
            (input) => reserveBackupBatchEffect([input]),
            { concurrency: "unbounded", discard: true }
          )
        }
        assert.lengthOf(yield* selectRows("backup"), 60)
      })
    )

    // A target's first incremental backup makes its repository too.
    it.effect("are all taken when they are first backups of many targets", () =>
      Effect.gen(function* () {
        yield* seed
        yield* Effect.forEach(
          Array.from({ length: 24 }, (_, index) =>
            reservation(String(index).padStart(12, "0"), {
              mode: "incremental",
              storageIds: [index % 2 ? storageId : null],
            })
          ),
          (input) => reserveBackupBatchEffect([input]),
          { concurrency: "unbounded", discard: true }
        )
        assert.lengthOf(yield* selectRows("backup"), 24)
        assert.lengthOf(yield* selectRows("backup_repository"), 24)
      })
    )
  })
})

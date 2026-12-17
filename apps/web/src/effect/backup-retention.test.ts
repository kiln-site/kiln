import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"

import { TestClock } from "effect/testing"
import {
  getBackupUsageEffect,
  reserveBackupDeleteEffect,
} from "@/effect/backups"
import { expiredBackupsEffect } from "@/effect/backup-retention"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertBackup, insertRows } from "@/test/seed"

const now = Date.UTC(2026, 5, 1)
const day = 24 * 60 * 60_000

const insertPolicy = (row: Record<string, number | string | null>) =>
  insertRows("backup_policy", {
    relay_id: "relay-one",
    target_kind: "instance",
    target_id: "instance-one",
    exclude_patterns: "[]",
    created_at: now,
    updated_at: now,
    ...row,
  })

// A backup of instance-one, made `age` days ago.
const insertAged = (
  id: string,
  age: number,
  bytes: number,
  row: Record<string, string | number> = {}
) => insertBackup(id, { bytes, created_at: now - age * day, ...row })

const expired = expiredBackupsEffect(now).pipe(
  Effect.map((backups) => backups.map((backup) => backup.backupId))
)

describeMysql("backup retention", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "deletes the oldest backups past a target's number, space, or age, and keeps the newest",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertPolicy({
            quantity_limit: 3,
            retention_days: 30,
            size_limit_bytes: 10_000,
          })
          yield* insertAged("newest", 1, 4_000)
          yield* insertAged("second", 2, 4_000)
          yield* insertAged("third", 3, 1_000)
          // The fourth newest, past the three kept.
          yield* insertAged("fourth", 4, 100)
          // Older than 30 days.
          yield* insertAged("aged", 40, 100)
          // Never retention's: a deleted server's last backup, a failed
          // one, and another target's.
          yield* insertAged("final", 50, 100, { reason: "final_delete" })
          yield* insertAged("failed", 50, 100, { status: "failed" })
          yield* insertAged("other", 50, 100, { target_id: "instance-two" })

          assert.deepStrictEqual(yield* expired, ["aged", "fourth"])
        })
    )

    it.effect(
      "keeps the longer tag protection but respects platform ceilings",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertPolicy({ quantity_limit: 1, admin_retention_days: 20 })
          for (const [id, age] of [
            ["new", 1],
            ["recent", 4],
            ["expired", 8],
            ["special", 12],
            ["limit", 21],
          ] as const)
            yield* insertAged(id, age, 100)
          assert.include(yield* expired, "special")
          yield* insertRows("tag", {
            id: "weekly",
            name: "weekly",
          })
          yield* insertRows("backup_tag_retention", {
            tag_id: "weekly",
            minimum_days: 7,
          })
          yield* insertRows("tag", {
            id: "monthly",
            name: "monthly",
          })
          yield* insertRows("backup_tag_retention", {
            tag_id: "monthly",
            minimum_days: 30,
          })
          yield* insertRows("tag_member", {
            tag_id: "weekly",
            subject_id: "instance-one",
          })
          for (const id of ["special", "limit"])
            yield* insertRows("tag_member", {
              tag_id: "monthly",
              subject_id: id,
            })
          assert.deepStrictEqual(yield* expired, ["limit", "expired"])
          yield* TestClock.setTime(now)
          for (const id of ["special", "recent"]) {
            const refusal = yield* Effect.flip(
              reserveBackupDeleteEffect({
                backupId: id,
                requestedBy: null,
                taskId: "retention",
              })
            )
            assert.isTrue(
              "code" in refusal && refusal.code === "backup_unavailable"
            )
          }
        })
    )
    it.effect(
      "inherits each tag limit without a policy row and rechecks after a change",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          for (const [id, days, count, size] of [
            ["daily", 10, 2, 500],
            ["weekly", 30, 4, 200],
          ] as const) {
            yield* insertRows("tag", { id, name: id })
            yield* insertRows("backup_tag_retention", {
              tag_id: id,
              retention_days: days,
              quantity_limit: count,
              size_limit_bytes: size,
            })
            yield* insertRows("tag_member", {
              tag_id: id,
              subject_id: "instance-one",
            })
          }
          for (const age of [1, 2, 12, 25, 28, 40])
            yield* insertAged(String(age), age, 100)
          assert.deepStrictEqual(yield* expired, ["40", "28"])
          assert.equal(
            (yield* getBackupUsageEffect(
              "relay-one",
              "instance",
              "instance-one"
            )).quantityLimit,
            4
          )
          yield* insertPolicy({ quantity_limit: 6 })
          assert.deepStrictEqual(yield* expired, ["40"])
          yield* TestClock.setTime(now)
          assert.isTrue(
            yield* Effect.isFailure(
              reserveBackupDeleteEffect({
                backupId: "28",
                requestedBy: null,
                taskId: "retention",
              })
            )
          )
          yield* insertRows("tag", { id: "cap", name: "cap" })
          yield* insertRows("backup_tag_retention", {
            tag_id: "cap",
            admin_size_limit_bytes: 250,
          })
          yield* insertRows("tag_member", {
            tag_id: "cap",
            subject_id: "instance-one",
          })
          assert.deepStrictEqual(yield* expired, ["40", "28", "25", "12"])
        })
    )
    it.effect(
      "applies a directly tagged backup's policy only to that backup",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertAged("recent", 1, 100)
          yield* insertAged("old", 15, 100)
          yield* insertAged("untagged", 16, 100)
          yield* insertRows("tag", { id: "daily", name: "daily" })
          yield* insertRows("backup_tag_retention", {
            tag_id: "daily",
            retention_days: 10,
          })
          yield* insertRows("tag_member", {
            tag_id: "daily",
            subject_id: "old",
          })
          assert.deepStrictEqual(yield* expired, ["old"])
        })
    )
    it.effect("keeps every backup of a target without retention", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertPolicy({})
        yield* insertAged("newest", 1, 100)
        yield* insertAged("ancient", 4_000, 100)

        assert.deepStrictEqual(yield* expired, [])
      })
    )
  })
})

import { randomUUID } from "node:crypto"

import { afterEach, assert, beforeEach, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import {
  runningBackupsEffect,
  type OverlapView,
} from "@/effect/backup-overlaps"
import {
  reserveBackupBatchEffect,
  reserveBackupDeleteEffect,
  reserveInstanceBackupEffect,
  updateBackupExcludesEffect,
  type BackupCreateReservation,
} from "@/effect/backups"
import { Database } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackupStorage,
  insertRelay,
  insertRows,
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

// An administrator, asking while Hearth hears from the Relay.
const anyone: OverlapView = {
  connectedRelays: new Set([relayId]),
  reader: { allowedScopes: [], appScopes: [], isAdmin: true },
}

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
            // Before a restore, each keeps what was there at its own moment.
            (input) =>
              reserveInstanceBackupEffect({ ...input, reason: "pre_restore" }),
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
          (input) => reserveBackupBatchEffect([input], anyone),
          { concurrency: "unbounded", discard: true }
        )
        assert.lengthOf(yield* selectRows("backup"), 24)
        assert.lengthOf(yield* selectRows("backup_repository"), 24)
      })
    )
  })
})

const server = "a".repeat(12)
const [media, uploads, extra] = ["1", "2", "3"].map((id) => id.repeat(40)) as [
  string,
  string,
  string,
]

// What a run of volumes on one Relay reserves, stopped together.
const stopped = (...volumes: ReadonlyArray<string>) => {
  const batchId = randomUUID()
  return volumes.map((id) =>
    reservation(id, {
      artifactKind: "tar_archive",
      batchId,
      batchSize: volumes.length,
      consistency: "stopped",
      targetKind: "volume",
    })
  )
}

/** Which of those asked for were given one already waiting. */
const reserve = (...inputs: ReadonlyArray<BackupCreateReservation>) =>
  reserveAs(anyone, ...inputs)
const reserveAs = (
  view: OverlapView,
  ...inputs: ReadonlyArray<BackupCreateReservation>
) =>
  reserveBackupBatchEffect(inputs, view).pipe(
    Effect.map((taken) =>
      taken.map(({ backupId, kind }) => (kind === "waiting" ? backupId : null))
    )
  )

const start = (backupId: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    yield* database.execute(
      "test",
      `UPDATE ${databaseTable("backup_task")}
          SET status = 'running', started_at = ? WHERE backup_id = ?`,
      [1_000, backupId]
    )
  })

// A backup a Relay's schedule queued, as its report catalogs it.
const schedule = (backupId: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    yield* database.execute(
      "test",
      `UPDATE ${databaseTable("backup")}
          SET reason = 'scheduled', created_by = NULL WHERE id = ?`,
      [backupId]
    )
  })

describeMysql("A backup asked for that would keep the same as another", () => {
  layer(TestDatabase)((it) => {
    it.effect("is one backup, however many ask at once", () =>
      Effect.gen(function* () {
        yield* seed
        const taken = yield* Effect.forEach(
          Array.from({ length: 12 }, (_, index) =>
            reservation(server, { name: `Backup ${index}` })
          ),
          (input) => reserveBackupBatchEffect([input], anyone),
          { concurrency: "unbounded" }
        )
        const [made, ...others] = yield* selectRows<{ id: string }>("backup")
        assert.isDefined(made)
        assert.lengthOf(others, 0)
        assert.deepStrictEqual(
          [...new Set(taken.flat().map(({ backupId }) => backupId))],
          [made.id]
        )
      })
    )

    it.effect(
      "is its own when that one is another kind or goes elsewhere",
      () =>
        Effect.gen(function* () {
          yield* seed
          const nightly = reservation(server)
          yield* reserve(nightly)

          assert.deepStrictEqual(
            yield* reserve(reservation(server, { mode: "full" })),
            [null]
          )
          assert.deepStrictEqual(
            yield* reserve(reservation(server, { storageIds: [storageId] })),
            [null]
          )
          assert.deepStrictEqual(
            yield* reserve(
              reservation(server, {
                mode: "full",
                storageIds: [null, storageId],
              })
            ),
            [null]
          )
          assert.deepStrictEqual(yield* reserve(reservation("b".repeat(12))), [
            null,
          ])
          assert.deepStrictEqual(yield* reserve(reservation(server)), [
            nightly.backupId,
          ])
        })
    )

    // What it holds was read before this one was asked for.
    it.effect("is its own once that one has started, which is said", () =>
      Effect.gen(function* () {
        yield* seed
        const first = reservation(server)
        yield* reserve(first)
        assert.lengthOf(
          yield* runningBackupsEffect([reservation(server)], anyone),
          0
        )
        yield* start(first.backupId)

        const running = yield* runningBackupsEffect(
          [reservation(server), reservation(server, { mode: "full" })],
          anyone
        )
        assert.deepStrictEqual(
          running.map(({ backupId, startedAt }) => ({ backupId, startedAt })),
          [{ backupId: first.backupId, startedAt: 1_000 }]
        )
        assert.deepStrictEqual(yield* reserve(reservation(server)), [null])
      })
    )

    it.effect("is its own when that one is for a restore", () =>
      Effect.gen(function* () {
        yield* seed
        yield* reserveInstanceBackupEffect({
          ...reservation(server),
          reason: "pre_restore",
        })
        assert.deepStrictEqual(
          yield* reserve(reservation(server, { mode: "full" })),
          [null]
        )
      })
    )

    // A Relay leaves nothing out of its schedules' backups, and a person's
    // leaves out what the target's settings say.
    it.effect("is a schedule's only where nothing is left out", () =>
      Effect.gen(function* () {
        yield* seed
        const other = "b".repeat(12)
        yield* insertRows("backup_policy", {
          created_at: 1,
          exclude_patterns: JSON.stringify(["cache/**"]),
          relay_id: relayId,
          target_id: other,
          target_kind: "instance",
          updated_at: 1,
        })
        const whole = reservation(server)
        const excluding = reservation(other)
        yield* reserve(whole, excluding)
        yield* schedule(whole.backupId)
        yield* schedule(excluding.backupId)

        assert.deepStrictEqual(
          yield* reserve(reservation(server), reservation(other)),
          [whole.backupId, null]
        )
      })
    )

    // Deleting one leaves its create waiting until its Relay is told, which
    // can be hours; it won't be kept then.
    it.effect("is its own when that one is being deleted", () =>
      Effect.gen(function* () {
        yield* seed
        const deleted = reservation(server)
        yield* reserve(deleted)
        yield* reserveBackupDeleteEffect({
          backupId: deleted.backupId,
          requestedBy: userId,
          taskId: randomUUID(),
        })

        assert.deepStrictEqual(yield* reserve(reservation(server)), [null])
        yield* start(deleted.backupId)
        assert.lengthOf(
          yield* runningBackupsEffect([reservation(server)], anyone),
          0
        )
      })
    )

    // The one waiting leaves out what the settings said when it was made.
    it.effect("is its own once what is left out has changed", () =>
      Effect.gen(function* () {
        yield* seed
        const exclude = (...patterns: ReadonlyArray<string>) =>
          TestClock.adjust("1 minute").pipe(
            Effect.andThen(
              updateBackupExcludesEffect({
                exclude: patterns,
                relayId,
                targetId: server,
                targetKind: "instance",
              })
            )
          )
        yield* exclude("world/**")
        yield* reserve(reservation(server))
        yield* exclude()

        const whole = reservation(server)
        assert.deepStrictEqual(yield* reserve(whole), [null])
        assert.deepStrictEqual(yield* reserve(reservation(server)), [
          whole.backupId,
        ])
      })
    )

    // Away, the Relay may have made that one hours ago; one it never had is
    // sent when it's back.
    it.effect("is its own when the Relay is away and has that one", () =>
      Effect.gen(function* () {
        yield* seed
        const away = { ...anyone, connectedRelays: new Set<string>() }
        const first = reservation(server)
        yield* reserveAs(away, first)
        assert.deepStrictEqual(yield* reserveAs(away, reservation(server)), [
          first.backupId,
        ])

        const database = yield* Database
        yield* database.execute(
          "test",
          `UPDATE ${databaseTable("backup_task")}
              SET relay_updated_at_ms = 1 WHERE backup_id = ?`,
          [first.backupId]
        )
        assert.deepStrictEqual(yield* reserve(reservation(server)), [
          first.backupId,
        ])
        assert.deepStrictEqual(yield* reserveAs(away, reservation(server)), [
          null,
        ])
      })
    )

    // Whoever may back up everything on a Relay needn't be able to see its
    // Apps, and their backups with them.
    it.effect("is its own for someone who can't see that one", () =>
      Effect.gen(function* () {
        yield* seed
        const appId = "c".repeat(12)
        const asked = () =>
          reservation(`${appId}/pgdata`, {
            artifactKind: "tar_archive",
            targetKind: "volume",
          })
        const sees = (reader: Partial<OverlapView["reader"]>): OverlapView => ({
          ...anyone,
          reader: {
            allowedScopes: [],
            appScopes: [],
            isAdmin: false,
            ...reader,
          },
        })
        const relayBackups = sees({
          allowedScopes: [
            { relayId, resourceId: relayId, resourceType: "relay" },
          ],
        })
        const theApp = sees({ appScopes: [{ appId, relayId }] })
        const made = asked()
        yield* reserve(made)

        assert.deepStrictEqual(yield* reserveAs(theApp, asked()), [
          made.backupId,
        ])
        assert.deepStrictEqual(yield* reserveAs(relayBackups, asked()), [null])

        yield* start(made.backupId)
        assert.lengthOf(yield* runningBackupsEffect([asked()], theApp), 1)
        assert.lengthOf(yield* runningBackupsEffect([asked()], relayBackups), 0)
      })
    )

    // Volumes taken in one stopped window agree with each other. Given from
    // two windows, or one short of a member, they wouldn't.
    it.effect("is a stopped run's only when that takes exactly the same", () =>
      Effect.gen(function* () {
        yield* seed
        const both = stopped(media, uploads)
        yield* reserve(...both)

        assert.deepStrictEqual(yield* reserve(...stopped(media)), [null])
        assert.deepStrictEqual(
          yield* reserve(...stopped(media, uploads, extra)),
          [null, null, null]
        )
        assert.deepStrictEqual(
          yield* reserve(...stopped(media, uploads)),
          both.map(({ backupId }) => backupId)
        )

        // Cancelling one of them to start over would break the rest.
        yield* Effect.forEach(both, ({ backupId }) => start(backupId))
        assert.lengthOf(yield* runningBackupsEffect(stopped(media), anyone), 0)
        assert.lengthOf(
          yield* runningBackupsEffect(stopped(media, uploads), anyone),
          2
        )
      })
    )
  })
})

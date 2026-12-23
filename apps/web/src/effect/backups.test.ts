import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import { relayBackupTaskReportSchema } from "@workspace/contracts"

import {
  linkInstanceBackupsEffect,
  listBackupCatalogPageEffect,
  reconcileBackupTaskEffect,
  reserveBackupCopyEffect,
  reserveBackupDeleteEffect,
  type BackupCatalogPageInput,
} from "@/effect/backups"
import { BackupStorageError } from "@/effect/errors"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertBackup,
  insertBackupStorage,
  insertRelay,
  insertRows,
  selectRows,
} from "@/test/seed"

const now = Date.UTC(2026, 8, 1)
const storageId = "5b0f3c1e-2a4d-4e6f-8a9b-0c1d2e3f4a5b"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
vi.stubEnv("KILN_INSTALLATION_ID", "kiln.dev")

const fresh = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(now)
})

const insertArtifact = (
  id: string,
  backupId: string,
  row: Parameters<typeof insertRows>[1] & object = {}
) =>
  insertRows("backup_artifact", {
    id,
    backup_id: backupId,
    destination_key: "local",
    status: "available",
    created_at: now,
    updated_at: now,
    ...row,
  })

const insertCreateTask = (id: string, backupId: string, status: string) =>
  insertRows("backup_task", {
    id,
    backup_id: backupId,
    task_kind: "create",
    status,
    created_at: now,
    updated_at: now,
  })

const backups = selectRows<{ id: string; relay_id: string; status: string }>(
  "backup"
)
const statusOf = (id: string) =>
  Effect.map(backups, (rows) => rows.find((row) => row.id === id)?.status)

describeMysql("backups", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keep a shared archive until the last backup linked to it is deleted",
      () =>
        Effect.gen(function* () {
          yield* fresh
          yield* insertBackupStorage(storageId)
          const archive = {
            bytes: 10,
            checksum_sha256: "a".repeat(64),
            object_key: "kiln/s3-archive.zip",
            storage_id: storageId,
          }
          yield* insertBackup("s3-archive", archive)
          yield* insertArtifact("s3-artifact", "s3-archive", {
            ...archive,
            destination_key: storageId,
          })
          yield* linkInstanceBackupsEffect({
            from: { instanceId: "instance-one", relayId: "relay-one" },
            linkedBy: "user-one",
            to: { instanceId: "instance-two", relayId: "relay-two" },
          })
          const linked = (yield* backups).find(
            (row) => row.relay_id === "relay-two"
          )!

          // The original goes first, as when the old server is cleaned up.
          const original = yield* reserveBackupDeleteEffect({
            backupId: "s3-archive",
            requestedBy: "user-one",
            taskId: "delete-original",
          })
          assert.deepStrictEqual(original, { kind: "removed" })
          assert.strictEqual(yield* statusOf("s3-archive"), "deleted")
          assert.strictEqual(yield* statusOf(linked.id), "available")

          // The last record sharing it deletes the archive itself, by the
          // backup it was made as.
          const last = yield* reserveBackupDeleteEffect({
            backupId: linked.id,
            requestedBy: "user-one",
            taskId: "delete-linked",
          })
          assert.strictEqual(last.kind, "dispatch")
          const dispatch = last.kind === "dispatch" ? last.dispatch : null
          assert.deepInclude(dispatch, {
            archive: { backupId: "s3-archive", targetId: "instance-one" },
            kind: "delete",
          })
          assert.strictEqual(
            dispatch?.artifacts[0]?.objectKey,
            "kiln/s3-archive.zip"
          )
        })
    )

    // Its owner could read whatever it is sent.
    it.effect("aren't copied to a destination someone else owns", () =>
      Effect.gen(function* () {
        yield* fresh
        yield* insertBackupStorage(storageId, { owner_user_id: "user-two" })
        yield* insertBackup("backup-one", { filename: "backup.zip" })
        yield* insertArtifact("source-artifact", "backup-one")

        const error = yield* Effect.flip(
          reserveBackupCopyEffect({
            artifactKind: "archive",
            backupId: "backup-one",
            filename: "backup.zip",
            relayId: "relay-one",
            requestedBy: "user-one",
            sourceArtifactId: "source-artifact",
            storageId,
            targetId: "instance-one",
            targetKind: "instance",
          })
        )

        assert.instanceOf(error, BackupStorageError)
        assert.lengthOf(yield* selectRows("backup_artifact"), 1)
        assert.lengthOf(yield* selectRows("backup_copy_task"), 0)
      })
    )

    it.effect("change only as their own Relay reports", () =>
      Effect.gen(function* () {
        yield* fresh
        const [own, another] = ["a".repeat(12), "b".repeat(12)] as const
        const backupId = "11111111-1111-4111-8111-111111111111"
        const artifactId = "11111111-1111-4111-8111-1111111111a1"
        const taskId = "11111111-1111-4111-8111-1111111111c1"
        const target = { id: "c".repeat(12), kind: "instance" }
        yield* insertRelay(own)
        yield* insertRelay(another)
        yield* insertBackup(backupId, {
          relay_id: own,
          status: "running",
          target_id: target.id,
        })
        yield* insertArtifact(artifactId, backupId, { status: "running" })
        yield* insertCreateTask(taskId, backupId, "running")
        const finished = relayBackupTaskReportSchema.parse({
          backupId,
          bytesCompleted: 2048,
          bytesTotal: 2048,
          createdAt: now,
          error: null,
          finishedAt: now + 1,
          input: {
            artifactKind: "archive",
            backupId,
            destination: { artifactId, kind: "local" },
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
            bytes: 2048,
            checksumSha256: "a".repeat(64),
            filename: `${backupId}.zip`,
            warnings: [],
          },
          startedAt: now,
          status: "succeeded",
          taskId,
          updatedAt: now + 1,
        })

        assert.isFalse(yield* reconcileBackupTaskEffect(finished, another))
        assert.strictEqual(yield* statusOf(backupId), "running")

        assert.isTrue(yield* reconcileBackupTaskEffect(finished, own))
        assert.strictEqual(yield* statusOf(backupId), "available")
      })
    )

    it.effect("are listed only to those whose grants cover them", () =>
      Effect.gen(function* () {
        yield* fresh
        const app = "a".repeat(12)
        for (const [id, target] of [
          ["server-a", { target_id: "server-a" }],
          ["server-b", { target_id: "server-b" }],
          [
            "app-volume",
            {
              artifact_kind: "tar_archive",
              target_id: `${app}/pgdata`,
              target_kind: "volume",
            },
          ],
          [
            "platform",
            {
              artifact_kind: "platform_bundle",
              target_id: "kiln.dev",
              target_kind: "platform",
            },
          ],
        ] as const) {
          yield* insertBackup(id, target)
          yield* insertCreateTask(`${id}-task`, id, "succeeded")
        }
        const seen = (input: Partial<BackupCatalogPageInput>) =>
          listBackupCatalogPageEffect({
            allowedScopes: [],
            appScopes: [],
            cursor: null,
            direction: "desc",
            isAdmin: false,
            limit: 50,
            scope: null,
            search: "",
            sort: "createdAt",
            status: null,
            userId: "user-a",
            ...input,
          }).pipe(
            Effect.map((page) => page.items.map((item) => item.record.id))
          )
        const relayId = "relay-one"
        const oneServer = [
          { relayId, resourceId: "server-a", resourceType: "instance" as const },
        ]
        const wholeRelay = [
          { relayId, resourceId: relayId, resourceType: "relay" as const },
        ]

        assert.deepStrictEqual(yield* seen({}), [])
        assert.deepStrictEqual(yield* seen({ allowedScopes: oneServer }), [
          "server-a",
        ])
        // The Relay's backup readers see neither its Apps' nor Kiln's own.
        assert.sameMembers(yield* seen({ allowedScopes: wholeRelay }), [
          "server-a",
          "server-b",
        ])
        assert.deepStrictEqual(
          yield* seen({ appScopes: [{ appId: app, relayId }] }),
          ["app-volume"]
        )
        // Asking for a resource narrows the grants; it never widens them.
        assert.deepStrictEqual(
          yield* seen({
            allowedScopes: oneServer,
            scope: { kind: "instance", relayId, targetId: "server-b" },
          }),
          []
        )
      })
    )
  })
})

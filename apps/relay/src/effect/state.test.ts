import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import type { BackupTaskInput } from "@workspace/contracts"

import { makeRelayStateLayer, RelayStateStore } from "./state.js"
import { BROWSER_AUTHORIZATION_FLOOR_RETENTION_MS } from "../browser-security.js"

describe("Relay state", () => {
  stateTest("never lowers what a browser's access was revoked to", () =>
    Effect.gen(function* () {
      const store = yield* RelayStateStore
      const now = Date.UTC(2026, 0, 4)
      const authority = {
        instanceId: "instance-a",
        issuer: "browser-issuer",
        loginSessionId: "session-a",
        subject: "user-a",
      }
      const instanceFloor = (minimumRevision: number) => ({
        minimumRevision,
        scope: { instanceId: "instance-a", kind: "instance" as const },
        subject: "user-a",
      })
      yield* store.reviseBrowserAuthorization(
        "browser-issuer",
        [
          instanceFloor(7),
          {
            minimumRevision: 9,
            scope: { kind: "login_session", loginSessionId: "session-a" },
            subject: "user-a",
          },
        ],
        3,
        now
      )
      const stale = yield* store.reviseBrowserAuthorization(
        "browser-issuer",
        [instanceFloor(2)],
        1,
        now + 1
      )
      assert.strictEqual(stale.issuerGeneration, 3)
      assert.strictEqual(stale.items[0]?.minimumRevision, 7)

      yield* TestClock.setTime(
        now + BROWSER_AUTHORIZATION_FLOOR_RETENTION_MS - 1
      )
      assert.deepInclude(yield* store.browserAuthority(authority), {
        issuerGeneration: 3,
        minimumRevision: 9,
      })
    })
  )

  stateTest("takes a file request's proof once, even when full", () =>
    Effect.gen(function* () {
      const store = yield* RelayStateStore
      const now = Date.UTC(2026, 0, 4)
      const reserve = (name: string) =>
        store.reserveBrowserFileReplay({
          capabilityId: `capability-${name}`,
          expiresAt: now + 60_000,
          maxEntries: 1,
          nonce: `nonce-${name}`,
          now,
        })
      assert.strictEqual(yield* reserve("a"), "reserved")
      assert.strictEqual(yield* reserve("a"), "replayed")
      assert.strictEqual(yield* reserve("b"), "full")
    })
  )

  stateTest("scrubs repository passwords from terminal journal rows", () =>
    Effect.gen(function* () {
      const store = yield* RelayStateStore
      const input: BackupTaskInput = {
        artifactKind: "restic_snapshot",
        backupId: "41100000-0000-4000-8000-000000000001",
        destination: {
          kind: "restic",
          repository: {
            kind: "s3",
            repositoryId: "41100000-0000-4000-8000-000000000021",
          },
          repositoryPassword: "repo-secret",
        },
        exclude: [],
        kind: "create",
        maxBytes: null,
        mode: "incremental",
        reason: "manual",
        target: { id: "instance-a", kind: "instance" },
        taskId: "41100000-0000-4000-8000-000000000011",
      }
      yield* store.enqueueBackupTask(input, 530)
      yield* store.claimNextBackupTask(540)
      yield* store.completeBackupTask(
        input.taskId,
        { bytes: 12, snapshotId: "abcdef12", warnings: [] },
        550
      )
      const completed = yield* store.getBackupTask(input.taskId)
      assert.strictEqual(completed?.status, "succeeded")
      assert.notInclude(JSON.stringify(completed), "repo-secret")
    })
  )
})

/** Gives each test its own SQLite file so tests never share rows or run order. */
function stateTest(
  name: string,
  body: () => Effect.Effect<unknown, unknown, RelayStateStore>
) {
  it.effect(name, () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "kiln-relay-state-"))),
      (directory) =>
        body().pipe(
          Effect.provide(makeRelayStateLayer(join(directory, "relay.sqlite")))
        ),
      (directory) =>
        Effect.sync(() => rmSync(directory, { force: true, recursive: true }))
    )
  )
}

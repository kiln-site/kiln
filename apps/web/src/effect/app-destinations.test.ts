import { S3Client } from "@aws-sdk/client-s3"
import { assert, layer } from "@effect/vitest"
import { relayStorageSyncSchema } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { saveBackupStorageEffect } from "@/backups/destinations/s3"
import { disposeAppRuntime } from "@/effect/runtime"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertUser, selectRows } from "@/test/seed"

import {
  addAppDestination,
  appDestinationConnection,
  changeAppDestination,
  forgetAppDestination,
  listAppDestinations,
  storageSnapshot,
} from "./app-destinations"
import { createAppRecordEffect } from "./managed-apps"

// The bucket and the Relay are the only fakes: the bucket takes anything,
// and the Relay stays away, so what it would be sent is read instead.
vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => ({}))
vi.mock("@/lib/relay-connection", () => ({
  relayRpc: async () => {
    throw new Error("Offline")
  },
}))
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)
const id = "2".repeat(12)
const other = "3".repeat(12)
const appId = "a".repeat(12)
const storage = {
  kind: "s3" as const,
  relayScope: [relayId],
  objectPrefix: "kiln/observability",
  bucket: "shared",
  region: "us-west-004",
  endpoint: "https://s3.example.com",
  secretAccessKey: "sensitive-key-material",
  accessKeyId: "provider-id",
  name: "Signals",
  forcePathStyle: true,
  allowPrivateNetwork: false,
}
const connect = (allocationId: string | null = null) =>
  appDestinationConnection("owner", id, "s3", relayId, appId, {
    allocationId,
    readOnly: false,
  })
const setup = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId, { enabled: 1 })
  yield* insertUser("owner")
  yield* addAppDestination("owner", id, storage)
})

describeMysql("App destinations", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "confines the provider to its Relay, rotates without redeploying and pauses access",
      () =>
        Effect.gen(function* () {
          yield* setup
          assert.isEmpty(yield* listAppDestinations("bob"))
          yield* Effect.flip(
            appDestinationConnection("bob", id, "s3", relayId, appId, {
              allocationId: null,
              readOnly: false,
            })
          )
          yield* Effect.flip(
            appDestinationConnection("owner", id, "s3", other, appId, {
              allocationId: null,
              readOnly: false,
            })
          )
          yield* Effect.flip(connect("../backups"))
          yield* forgetAppDestination("bob", id)
          const first = yield* connect()
          assert.isFalse(
            JSON.stringify([
              first,
              yield* listAppDestinations("owner"),
              yield* selectRows("app_destination"),
            ]).includes(storage.secretAccessKey)
          )
          assert.isEmpty(yield* selectRows("backup_storage"))
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
            gatewayGrant: first.grant,
          })
          assert.isNull(yield* storageSnapshot(other))
          const snapshot = relayStorageSyncSchema.parse(
            yield* storageSnapshot(relayId)
          )
          assert.strictEqual(
            snapshot.grants[0]?.secret,
            first.environment.AWS_SECRET_ACCESS_KEY
          )
          assert.strictEqual(
            snapshot.grants[0]?.path,
            "kiln/observability/" + first.grant.allocationId
          )
          yield* changeAppDestination("owner", id, {
            accessKeyId: "new",
            secretAccessKey: "new-provider-secret",
          })
          const changed = yield* storageSnapshot(relayId)
          assert.strictEqual(
            changed?.destinations[0]?.secretAccessKey,
            "new-provider-secret"
          )
          assert.deepStrictEqual(changed?.grants, snapshot.grants)
          yield* changeAppDestination("owner", id, { enabled: false })
          const paused = yield* storageSnapshot(relayId)
          assert.isEmpty(paused!.destinations)
          assert.isEmpty(paused!.grants)
          yield* Effect.flip(connect())
          yield* changeAppDestination("owner", id, { enabled: true })
          assert.deepStrictEqual(
            (yield* storageSnapshot(relayId))?.grants,
            snapshot.grants
          )
        })
    )

    it.effect(
      "allows sibling backups but blocks overlapping storage in either order",
      () =>
        Effect.gen(function* () {
          yield* setup
          const backup = {
            ...storage,
            id: "11111111-1111-4111-8111-111111111111",
            name: "Backups",
            enabled: true,
            ownerUserId: null,
          }
          yield* saveBackupStorageEffect({
            ...backup,
            objectPrefix: "kiln/backups",
          })
          yield* Effect.flip(
            saveBackupStorageEffect({ ...backup, objectPrefix: "kiln" })
          )
          yield* Effect.flip(
            addAppDestination("owner", other, {
              ...storage,
              name: "Forbidden",
              objectPrefix: "kiln/backups/child",
            })
          )
        })
    )
  })
})

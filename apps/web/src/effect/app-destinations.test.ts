import { S3Client } from "@aws-sdk/client-s3"
import { assert, layer } from "@effect/vitest"
import { Deferred, Exit, Effect, Fiber } from "effect"
import { StateConflictError } from "./errors"
import { vi } from "vite-plus/test"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { createAppRecordEffect, deleteAppRecordEffect } from "./managed-apps"
import { insertRelay, insertRows, insertUser, selectRows } from "@/test/seed"
import {
  changeAppDestination,
  reconcileRelayStorage,
  rebindRelayStorage,
  storageSnapshot,
  syncRelayStorage,
  addAppDestination,
  appDestinationConnection,
  forgetAppDestination,
  listAppDestinations,
} from "./app-destinations"

vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => ({}))
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
import { saveBackupStorageEffect } from "@/backups/destinations/s3"
import { relayStorageSyncSchema } from "@workspace/contracts"
import { disposeAppRuntime } from "@/effect/runtime"
import { afterAll } from "vite-plus/test"
afterAll(() => disposeAppRuntime())
const relay = vi.hoisted(() => ({
  online: false,
  revision: "0",
  conflict: false,
  active: [] as string[],
  delayNext: null as null | (() => Promise<void>),
}))
vi.mock("@/lib/relay-connection", () => ({
  relayRpc: async (
    _endpoint: unknown,
    _operation: string,
    payload: unknown
  ) => {
    if (!relay.online) throw new Error("Offline")
    const snapshot = relayStorageSyncSchema.parse(payload)
    const delay = relay.delayNext
    relay.delayNext = null
    if (delay) await delay()
    if (
      BigInt(relay.revision) > BigInt(snapshot.revision) ||
      (relay.conflict && relay.revision === snapshot.revision)
    )
      return { status: "superseded", revision: relay.revision }
    relay.revision = snapshot.revision
    relay.active = snapshot.grants.map((g) => g.appId)
    relay.conflict = false
    return { status: "applied", revision: relay.revision }
  },
}))

const relayId = "1".repeat(12),
  id = "2".repeat(12),
  other = "3".repeat(12),
  appId = "a".repeat(12)
const storage = {
  kind: "s3" as const,
  relayId,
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
const connect = (prefix: string, destination = id) =>
  appDestinationConnection("owner", destination, "s3", relayId, appId, prefix)
const setup = Effect.gen(function* () {
  yield* resetDatabase
  relay.delayNext = null
  relay.online = false
  relay.revision = "0"
  relay.conflict = false
  relay.active = []
  yield* insertRelay(relayId, { enabled: 1 })
  yield* insertUser("owner")
  yield* addAppDestination("owner", id, storage)
})
describeMysql("App destinations", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "a replacement link gets previously acknowledged grants and retries an interrupted handoff",
      () =>
        Effect.gen(function* () {
          yield* setup
          const first = yield* connect("logs")
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
            destinationResource: first.resource,
            gatewayGrant: first.grant,
          })
          relay.online = true
          yield* syncRelayStorage(relayId)
          relay.active = []
          relay.revision = "0"
          yield* rebindRelayStorage(relayId)
          assert.deepStrictEqual(relay.active, [appId])
          relay.active = []
          relay.revision = "0"
          relay.online = false
          yield* rebindRelayStorage(relayId)
          assert.isTrue((yield* listAppDestinations("owner"))[0]!.pending)
          relay.online = true
          yield* reconcileRelayStorage(relayId, true)
          assert.deepStrictEqual(relay.active, [appId])
          assert.isFalse((yield* listAppDestinations("owner"))[0]!.pending)
        })
    )
    it.effect(
      "a delayed deploy can finish after a newer pause without restoring the old grant",
      () =>
        Effect.gen(function* () {
          yield* setup
          const first = yield* connect("logs")
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
            destinationResource: first.resource,
            gatewayGrant: first.grant,
          })
          relay.online = true
          const sent = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          relay.delayNext = async () => {
            Deferred.doneUnsafe(sent, Exit.void)
            await Effect.runPromise(Deferred.await(release))
          }
          const stale = yield* syncRelayStorage(relayId).pipe(Effect.forkChild)
          yield* Deferred.await(sent)
          const paused = yield* changeAppDestination("owner", id, {
            enabled: false,
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
          assert.isTrue(paused.synced)
          yield* Fiber.join(stale)
          assert.isEmpty(relay.active)
          assert.isFalse((yield* listAppDestinations("owner"))[0]!.pending)
        })
    )
    it.effect(
      "converges on the restored owner state when the Relay has newer or conflicting grants",
      () =>
        Effect.gen(function* () {
          yield* setup
          relay.online = true
          relay.revision = "13"
          relay.active = [appId]
          // A restore can even predate the first grant on this Relay.
          yield* reconcileRelayStorage(relayId, false)
          assert.isEmpty(relay.active)
          const first = yield* connect("logs")
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
            destinationResource: first.resource,
            gatewayGrant: first.grant,
          })
          relay.revision = (yield* storageSnapshot(relayId))!.revision
          relay.conflict = true
          yield* syncRelayStorage(relayId)
          assert.deepStrictEqual(relay.active, [appId])
          relay.revision = "210"
          yield* changeAppDestination("owner", id, { enabled: false })
          assert.isEmpty(relay.active)
          assert.isFalse((yield* listAppDestinations("owner"))[0]!.pending)
        })
    )
    it.effect(
      "leaves previous direct-key connections visible to forget but unavailable to Apps",
      () =>
        Effect.gen(function* () {
          yield* setup
          yield* insertRows("app_destination", {
            id: other,
            owner_id: "owner",
            kind: "s3",
            name: "Old",
            configuration: "old-ciphertext",
          })
          const legacy = (yield* listAppDestinations("owner")).find(
            (row) => row.id === other
          )
          assert.isTrue(legacy?.legacy)
          assert.isFalse(legacy?.enabled)
          yield* Effect.flip(connect("logs", other))
          yield* forgetAppDestination("owner", other)
          assert.isFalse(
            (yield* listAppDestinations("owner")).some(
              (row) => row.id === other
            )
          )
        })
    )
    it.effect(
      "reserves nested paths across installs and keys until the Relay acknowledges revocation",
      () =>
        Effect.gen(function* () {
          yield* setup
          yield* addAppDestination("owner", other, {
            ...storage,
            name: "Another key",
            accessKeyId: "another",
          })
          const first = yield* connect("logs")
          const second = yield* connect("logs/child", other)
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
            destinationResource: first.resource,
            gatewayGrant: first.grant,
          })
          const conflict = yield* Effect.flip(
            createAppRecordEffect({
              appId: "b".repeat(12),
              name: "Duplicate",
              relayId,
              createdBy: "owner",
              destinationResource: second.resource,
              gatewayGrant: second.grant,
            })
          )
          assert.instanceOf(conflict, StateConflictError)
          yield* connect("logs2")
          yield* Effect.flip(forgetAppDestination("owner", id))
          yield* deleteAppRecordEffect(relayId, appId)
          yield* Effect.flip(connect("logs", other))
          relay.online = true
          yield* syncRelayStorage(relayId)
          yield* connect("logs", other)
        })
    )
    it.effect(
      "confines the provider to its Relay, rotates without redeploying and pauses access",
      () =>
        Effect.gen(function* () {
          yield* setup
          assert.isEmpty(yield* listAppDestinations("bob"))
          yield* Effect.flip(
            appDestinationConnection("bob", id, "s3", relayId, appId, "logs")
          )
          yield* Effect.flip(
            appDestinationConnection("owner", id, "s3", other, appId, "logs")
          )
          yield* Effect.flip(connect("../backups"))
          yield* forgetAppDestination("bob", id)
          const first = yield* connect("logs")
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
            destinationResource: first.resource,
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
            "kiln/observability/logs"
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
          yield* Effect.flip(connect("traces"))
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

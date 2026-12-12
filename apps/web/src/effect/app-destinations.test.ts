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
  destinationAccess,
  reconcileRelayStorage,
  rebindRelayStorage,
  storageSnapshot,
  storageForCopy,
  transferAppStorage,
  syncRelayStorage,
  addAppDestination,
  appDestinationConnection,
  forgetAppDestination,
  forgetAppStorage,
  listAppDestinations,
} from "./app-destinations"

vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => ({}))
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
import { saveBackupStorageEffect } from "@/backups/destinations/s3"
import { relayStorageSyncSchema } from "@workspace/contracts"
import { deletePersistedRelayEffect } from "@/lib/relay-registry"
import { disposeAppRuntime } from "@/effect/runtime"
import { afterAll } from "vite-plus/test"
afterAll(() => disposeAppRuntime())
const relay = vi.hoisted(() => ({
  online: false,
  revision: "0",
  conflict: false,
  active: [] as string[],
  second: { revision: "0", active: [] as string[], online: true },
  delayNext: null as null | (() => Promise<void>),
}))
vi.mock("@/lib/relay-connection", () => ({
  relayRpc: async (
    endpoint: { id: string },
    _operation: string,
    payload: unknown
  ) => {
    const node = endpoint.id === relayId ? relay : relay.second
    if (!node.online) throw new Error("Offline")
    const snapshot = relayStorageSyncSchema.parse(payload)
    const delay = relay.delayNext
    relay.delayNext = null
    if (delay) await delay()
    if (
      BigInt(node.revision) > BigInt(snapshot.revision) ||
      (relay.conflict && node.revision === snapshot.revision)
    )
      return { status: "superseded", revision: node.revision }
    node.revision = snapshot.revision
    node.active = snapshot.grants.map((g) => g.appId)
    relay.conflict = false
    return { status: "applied", revision: node.revision }
  },
}))

const relayId = "1".repeat(12),
  id = "2".repeat(12),
  other = "3".repeat(12),
  appId = "a".repeat(12)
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
const connect = (
  allocationId: string | null = null,
  destination = id,
  app = appId,
  readOnly = false
) =>
  appDestinationConnection("owner", destination, "s3", relayId, app, {
    allocationId,
    readOnly,
  })
const setup = Effect.gen(function* () {
  yield* resetDatabase
  relay.delayNext = null
  relay.second = { revision: "0", active: [], online: true }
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
      "keeps explicit trust fixed and expands account access without sharing it",
      () =>
        Effect.gen(function* () {
          yield* setup
          yield* forgetAppDestination("owner", id)
          const second = "4".repeat(12),
            third = "5".repeat(12)
          yield* insertRelay(second, { enabled: 1, name: "Relay B" })
          yield* addAppDestination("owner", id, {
            ...storage,
            relayScope: [relayId, second],
          })
          yield* addAppDestination("owner", other, {
            ...storage,
            name: "Personal",
            relayScope: "account",
          })
          yield* insertRelay(third, { enabled: 1, name: "Relay C" })
          const choice = { allocationId: null, readOnly: false }
          yield* appDestinationConnection(
            "owner",
            id,
            "s3",
            second,
            appId,
            choice
          )
          yield* Effect.flip(
            appDestinationConnection("owner", id, "s3", third, appId, choice)
          )
          yield* Effect.flip(
            appDestinationConnection("bob", other, "s3", third, appId, choice)
          )
          const first = yield* appDestinationConnection(
            "owner",
            other,
            "s3",
            third,
            appId,
            choice
          )
          yield* createAppRecordEffect({
            appId,
            name: "Logs",
            relayId: third,
            createdBy: "owner",
            gatewayGrant: first.grant,
          })
          assert.deepStrictEqual(
            (yield* storageSnapshot(third))?.destinations.map((d) => d.id),
            [other]
          )
          assert.isEmpty(yield* listAppDestinations("bob"))
          assert.isNull(yield* storageSnapshot(second))
          const duplicate = yield* storageForCopy(
            "owner",
            { relayId: third, id: appId },
            { relayId: second, id: "e".repeat(12) },
            false
          )
          assert.strictEqual(duplicate.grant.storageId, other)
        })
    )
    it.effect(
      "lets a private owner withdraw a key without requiring continued Relay access",
      () =>
        Effect.gen(function* () {
          yield* setup
          yield* forgetAppDestination("owner", id)
          const second = "4".repeat(12)
          yield* insertRelay(second, { enabled: 1, name: "Relay B" })
          yield* addAppDestination("owner", id, {
            ...storage,
            relayScope: [relayId, second],
            allowPrivateNetwork: true,
          })
          const first = yield* connect()
          yield* createAppRecordEffect({
            appId,
            name: "Logs",
            relayId,
            createdBy: "owner",
            gatewayGrant: first.grant,
          })
          relay.online = true
          yield* syncRelayStorage(relayId)
          assert.deepStrictEqual(relay.active, [appId])
          const pause = { enabled: false }
          yield* Effect.flip(destinationAccess("bob", id, pause))
          assert.isNull(yield* destinationAccess("owner", id, pause))
          yield* changeAppDestination("owner", id, pause)
          assert.isEmpty(relay.active)
          for (const change of [
            { enabled: true },
            { accessKeyId: "new", secretAccessKey: "rotated" },
          ]) {
            assert.deepStrictEqual(
              yield* destinationAccess("owner", id, change),
              {
                relayScope: [relayId, second],
                allowPrivateNetwork: true,
              }
            )
          }
        })
    )
    it.effect(
      "keeps a removed Relay from blocking rotation on the remaining trusted Relay",
      () =>
        Effect.gen(function* () {
          yield* setup
          const second = "4".repeat(12)
          yield* insertRelay(second, { enabled: 0, name: "Relay B" })
          yield* addAppDestination("owner", other, {
            ...storage,
            name: "Both",
            relayScope: [relayId, second],
          })
          const rotate = { accessKeyId: "new", secretAccessKey: "rotated" }
          const required = destinationAccess("owner", other, rotate)
          assert.deepStrictEqual((yield* required)?.relayScope, [
            relayId,
            second,
          ])
          yield* deletePersistedRelayEffect(second)
          assert.deepStrictEqual((yield* required)?.relayScope, [relayId])
          yield* changeAppDestination("owner", other, rotate)
          const saved = (yield* listAppDestinations("owner")).find(
            (row) => row.id === other
          )
          assert.deepStrictEqual(saved?.relayScope, [relayId])
          yield* deletePersistedRelayEffect(relayId)
          yield* Effect.flip(required)
          assert.isNull(
            yield* destinationAccess("owner", other, { enabled: false })
          )
        })
    )
    it.effect(
      "shares the platform connection, isolates storage and reconciles every consumer after rotation",
      () =>
        Effect.gen(function* () {
          yield* setup
          yield* insertUser("bob")
          yield* forgetAppDestination("owner", id)
          yield* addAppDestination("owner", id, {
            ...storage,
            relayScope: "platform",
          })
          assert.strictEqual(
            (yield* destinationAccess("bob", id, { enabled: false }))
              ?.relayScope,
            "platform"
          )
          yield* Effect.flip(forgetAppDestination("bob", id))
          yield* Effect.flip(
            changeAppDestination("bob", id, { enabled: false })
          )
          const second = "4".repeat(12),
            appB = "c".repeat(12)
          yield* insertRelay(second, { enabled: 1, name: "Relay B" })
          const first = yield* connect()
          yield* createAppRecordEffect({
            appId,
            name: "Logs",
            relayId,
            createdBy: "owner",
            gatewayGrant: first.grant,
          })
          assert.isEmpty((yield* listAppDestinations("bob"))[0]!.allocations)
          yield* Effect.flip(
            appDestinationConnection("bob", id, "s3", second, appB, {
              allocationId: first.grant.allocationId,
              readOnly: true,
            })
          )
          const next = yield* appDestinationConnection(
            "bob",
            id,
            "s3",
            second,
            appB,
            { allocationId: null, readOnly: false }
          )
          yield* createAppRecordEffect({
            appId: appB,
            name: "Metrics",
            relayId: second,
            createdBy: "bob",
            gatewayGrant: next.grant,
          })
          assert.notStrictEqual(next.grant.resource, first.grant.resource)
          assert.deepStrictEqual(
            (yield* listAppDestinations("bob"))[0]!.allocations.map(
              (a) => a.writer
            ),
            [appB]
          )
          assert.deepStrictEqual(
            (yield* listAppDestinations("owner"))[0]!.allocations.map(
              (a) => a.writer
            ),
            [appId]
          )
          yield* changeAppDestination(
            "admin",
            id,
            { accessKeyId: "new", secretAccessKey: "rotated" },
            true
          )
          assert.deepStrictEqual(relay.second.active, [appB])
          for (const node of [relayId, second])
            assert.strictEqual(
              (yield* storageSnapshot(node))?.destinations[0]?.secretAccessKey,
              "rotated"
            )
          assert.isTrue((yield* listAppDestinations("owner"))[0]!.pending)
          assert.isFalse((yield* listAppDestinations("bob"))[0]!.pending)
          assert.isTrue((yield* listAppDestinations("admin", true))[0]!.pending)
          relay.online = true
          yield* reconcileRelayStorage(relayId, true)
          assert.deepStrictEqual(relay.active, [appId])
          yield* changeAppDestination("admin", id, { enabled: false }, true)
          assert.isEmpty(relay.second.active)
          assert.isEmpty(relay.active)
          assert.isFalse((yield* listAppDestinations("owner"))[0]!.pending)
        })
    )

    it.effect(
      "stages moves without granting access, waits for revocation and reverses an interrupted transfer",
      () =>
        Effect.gen(function* () {
          yield* setup
          const source = { id: appId, relayId }
          const target = { id: "c".repeat(12), relayId: "4".repeat(12) }
          yield* insertRelay(target.relayId, { enabled: 1, name: "Relay B" })
          const first = yield* connect()
          yield* createAppRecordEffect({
            appId,
            name: "Logs",
            relayId,
            createdBy: "owner",
            gatewayGrant: first.grant,
          })
          yield* Effect.flip(storageForCopy("owner", source, target, true))
          yield* addAppDestination("owner", other, {
            ...storage,
            relayScope: [target.relayId],
            name: "On B",
            accessKeyId: "provider-b",
          })
          yield* Effect.flip(storageForCopy("bob", source, target, true))
          const clone = yield* storageForCopy("owner", source, target, false)
          assert.notStrictEqual(clone.resource, first.resource)
          assert.notStrictEqual(
            clone.environment.AWS_SECRET_ACCESS_KEY,
            first.environment.AWS_SECRET_ACCESS_KEY
          )
          const next = yield* storageForCopy("owner", source, target, true)
          assert.strictEqual(next.resource, first.resource)
          yield* createAppRecordEffect({
            appId: target.id,
            name: "New",
            relayId: target.relayId,
            createdBy: "owner",
            gatewayGrant: next.grant,
          })
          relay.online = true
          yield* syncRelayStorage(relayId)
          yield* syncRelayStorage(target.relayId)
          assert.deepStrictEqual(relay.active, [appId])
          assert.isEmpty(relay.second.active)
          // Cancelling before handoff needs no response from the target.
          relay.second.online = false
          yield* transferAppStorage(target, source)
          assert.deepStrictEqual(relay.active, [appId])
          relay.second.online = true
          relay.online = false
          yield* Effect.flip(transferAppStorage(source, target))
          yield* syncRelayStorage(target.relayId)
          assert.isEmpty(relay.second.active)
          relay.online = true
          yield* transferAppStorage(target, source)
          assert.deepStrictEqual(relay.active, [appId])
          yield* transferAppStorage(source, target)
          assert.isEmpty(relay.active)
          assert.deepStrictEqual(relay.second.active, [target.id])
          assert.strictEqual(
            (yield* storageSnapshot(target.relayId))!.destinations[0]
              ?.accessKeyId,
            "provider-b"
          )
          relay.second.online = false
          yield* Effect.flip(transferAppStorage(target, source))
          // A replay after undo committed still needs the target to
          // acknowledge revocation. The original must not get a grant yet.
          yield* Effect.flip(transferAppStorage(target, source))
          assert.deepStrictEqual(relay.second.active, [target.id])
          yield* syncRelayStorage(relayId)
          assert.isEmpty(relay.active)
          relay.second.online = true
          yield* reconcileRelayStorage(target.relayId, true)
          yield* reconcileRelayStorage(relayId, true)
          assert.isEmpty(relay.second.active)
          assert.deepStrictEqual(relay.active, [appId])
        })
    )
    it.effect(
      "a replacement link gets previously acknowledged grants and retries an interrupted handoff",
      () =>
        Effect.gen(function* () {
          yield* setup
          const first = yield* connect()
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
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
          const first = yield* connect()
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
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
          const first = yield* connect()
          yield* createAppRecordEffect({
            appId,
            name: "Loki",
            relayId,
            createdBy: "owner",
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
          yield* Effect.flip(connect(null, other))
          yield* forgetAppDestination("owner", other)
          assert.isFalse(
            (yield* listAppDestinations("owner")).some(
              (row) => row.id === other
            )
          )
        })
    )
    it.effect(
      "retains an allocation through deletion and only reassigns its writer after acknowledgement",
      () =>
        Effect.gen(function* () {
          yield* setup
          const first = yield* connect()
          const allocate = (app: string, grant: typeof first.grant) =>
            createAppRecordEffect({
              appId: app,
              name: app,
              relayId,
              createdBy: "owner",
              gatewayGrant: grant,
            })
          yield* allocate(appId, first.grant)
          const allocation = first.grant.allocationId
          assert.notStrictEqual((yield* connect()).resource, first.resource)
          yield* Effect.flip(connect(allocation))
          yield* Effect.flip(forgetAppStorage("owner", allocation))
          const reader = "b".repeat(12)
          const read = yield* connect(allocation, id, reader, true)
          yield* allocate(reader, read.grant)
          const duplicate = yield* storageForCopy(
            "owner",
            { id: reader, relayId },
            { id: "e".repeat(12), relayId },
            false
          )
          assert.isTrue(duplicate.grant.readOnly)
          assert.strictEqual(duplicate.resource, read.resource)
          assert.notStrictEqual(
            duplicate.environment.AWS_SECRET_ACCESS_KEY,
            read.environment.AWS_SECRET_ACCESS_KEY
          )
          const grants = (yield* storageSnapshot(relayId))!.grants
          assert.deepStrictEqual(
            grants.map((g) => g.readOnly),
            [false, true]
          )
          assert.strictEqual(grants[0]!.path, grants[1]!.path)
          assert.notStrictEqual(grants[0]!.secret, grants[1]!.secret)
          yield* Effect.flip(forgetAppDestination("owner", id))
          yield* deleteAppRecordEffect(relayId, appId)
          yield* Effect.flip(connect(allocation))
          relay.online = true
          yield* syncRelayStorage(relayId)
          yield* Effect.flip(forgetAppStorage("owner", allocation))
          const one = "c".repeat(12),
            two = "d".repeat(12)
          const a = yield* connect(allocation, id, one),
            b = yield* connect(allocation, id, two)
          yield* allocate(one, a.grant)
          assert.instanceOf(
            yield* Effect.flip(allocate(two, b.grant)),
            StateConflictError
          )
          assert.strictEqual(a.resource, first.resource)
          assert.notStrictEqual(
            a.environment.AWS_SECRET_ACCESS_KEY,
            first.environment.AWS_SECRET_ACCESS_KEY
          )
          relay.online = false
          yield* deleteAppRecordEffect(relayId, one)
          yield* deleteAppRecordEffect(relayId, reader)
          yield* Effect.flip(forgetAppStorage("owner", allocation))
          relay.online = true
          yield* syncRelayStorage(relayId)
          yield* forgetAppDestination("owner", id)
          yield* addAppDestination("owner", other, {
            ...storage,
            name: "New key",
          })
          yield* forgetAppStorage("bob", allocation)
          const stale = yield* connect(allocation, other)
          assert.strictEqual(stale.resource, first.resource)
          yield* forgetAppStorage("owner", allocation)
          assert.isEmpty((yield* listAppDestinations("owner"))[0]!.allocations)
          yield* Effect.flip(connect(allocation, other))
          yield* Effect.flip(allocate(appId, stale.grant))
        })
    )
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

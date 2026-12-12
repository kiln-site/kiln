import { S3Client } from "@aws-sdk/client-s3"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { StateConflictError } from "./errors"
import { vi } from "vite-plus/test"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { createAppRecordEffect, deleteAppRecordEffect } from "./managed-apps"
import { insertRelay, insertUser, selectRows } from "@/test/seed"
import {
  addAppDestination,
  appDestinationConnection,
  forgetAppDestination,
  listAppDestinations,
} from "./app-destinations"

vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => ({}))
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
describeMysql("App destinations", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "reserves a bucket across installs and saved keys until the App is deleted",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const relayId = "1".repeat(12)
          yield* insertRelay(relayId, { enabled: 1 })
          yield* insertUser("owner")
          const storage = {
            kind: "s3" as const,
            bucket: "logs",
            region: "us-west-004",
            endpoint: "https://s3.example.com",
            secretAccessKey: "sensitive-key-material",
            forcePathStyle: true,
            allowPrivateNetwork: false,
          }
          const original = "2".repeat(12)
          const replacement = "3".repeat(12)
          yield* addAppDestination("owner", original, {
            ...storage,
            name: "Logs",
            accessKeyId: "first",
          })
          yield* addAppDestination("owner", replacement, {
            ...storage,
            name: "New key",
            accessKeyId: "second",
          })
          // Two concurrent installations both finished preflight before either wrote.
          const first = yield* appDestinationConnection("owner", original, "s3")
          const second = yield* appDestinationConnection(
            "owner",
            replacement,
            "s3"
          )
          const appId = "a".repeat(12)
          yield* createAppRecordEffect({
            appId,
            name: "Logs",
            relayId,
            createdBy: "owner",
            destinationResource: first.resource,
          })
          const conflict = yield* Effect.flip(
            createAppRecordEffect({
              appId: "b".repeat(12),
              name: "Duplicate",
              relayId,
              createdBy: "owner",
              destinationResource: second.resource,
            })
          )
          assert.instanceOf(conflict, StateConflictError)
          yield* forgetAppDestination("owner", original)
          const retry = yield* Effect.flip(
            appDestinationConnection("owner", replacement, "s3")
          )
          assert.strictEqual(retry._tag, "StateConflictError")
          yield* deleteAppRecordEffect(relayId, appId)
          yield* appDestinationConnection("owner", replacement, "s3")
        })
    )
    it.effect(
      "only delivers matching credentials to their owner and keeps them out of listings and backup storage",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const id = "0123456789ab"
          const secretAccessKey = "sensitive-key-material"
          yield* addAppDestination("alice", id, {
            kind: "s3",
            name: "Logs",
            bucket: "logs",
            region: "us-west-004",
            endpoint: "https://s3.example.com",
            accessKeyId: "access",
            secretAccessKey,
            forcePathStyle: true,
            allowPrivateNetwork: false,
          })
          assert.deepStrictEqual(yield* listAppDestinations("alice"), [
            { id, kind: "s3", name: "Logs" },
          ])
          assert.deepStrictEqual(yield* listAppDestinations("bob"), [])
          assert.isFalse(
            JSON.stringify(yield* selectRows("app_destination")).includes(
              secretAccessKey
            )
          )
          assert.isEmpty(yield* selectRows("backup_storage"))
          yield* Effect.flip(appDestinationConnection("bob", id, "s3"))
          yield* Effect.flip(appDestinationConnection("alice", id, "another"))
          yield* forgetAppDestination("bob", id)
          const variables = yield* appDestinationConnection("alice", id, "s3")
          assert.strictEqual(
            variables.environment.AWS_SECRET_ACCESS_KEY,
            secretAccessKey
          )
          yield* forgetAppDestination("alice", id)
          yield* Effect.flip(appDestinationConnection("alice", id, "s3"))
        })
    )
  })
})

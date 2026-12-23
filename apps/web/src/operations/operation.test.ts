import { assert, layer } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { afterAll } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"

// Registers resource deletion, whose locks a restart takes back.
import "@/lib/resource-deletion.server"
import { restoreLockingOperations } from "./durable"
import { exclusive, partKey, resourceKey, shared } from "./lanes"
import { operation, runOperation } from "./operation"
import { finishOperation, recordOperation } from "./records"

afterAll(() => disposeAppRuntime())

const person = { id: "person-one", name: "Sam" } as AuthenticatedUser
const server = resourceKey("instance", "relay-one", "alpha")
const serverDns = partKey(server, "dns")

const changeDns = operation<void>()({
  doing: "Changing this game server's domains",
  locks: () => [exclusive(serverDns)],
  name: "test.dns",
  run: () => Effect.succeed("changed"),
})

describeMysql("Hearth operations", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keeps a person waiting behind the same kind of change only, then checks them again",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const power = partKey(server, "power")
          const release = yield* Deferred.make<void>()
          const starting = yield* runOperation(
            operation<void>()({
              doing: "Starting this game server",
              locks: () => [exclusive(power)],
              name: "test.power",
              run: () => Deferred.await(release),
            }),
            undefined,
            { user: person }
          ).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.yieldNow

          // Other everyday work on the server runs beside it.
          const saved = yield* runOperation(
            operation<void>()({
              doing: "Saving a file",
              locks: () => [shared(server)],
              name: "test.save",
              run: () => Effect.succeed("saved"),
            }),
            undefined,
            { user: person }
          )
          assert.strictEqual(saved, "saved")

          // Another power action waits its turn, and is checked again once
          // it has: one no longer allowed by then doesn't run.
          let allowed = true
          let ran = false
          const stopping = yield* runOperation(
            operation<void>()({
              authorize: () =>
                Effect.suspend(() =>
                  allowed
                    ? Effect.void
                    : Effect.fail(new Error("No longer allowed"))
                ),
              doing: "Stopping this game server",
              locks: () => [exclusive(power)],
              name: "test.power.stop",
              run: () => Effect.sync(() => (ran = true)),
            }),
            undefined,
            { user: person }
          ).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.yieldNow
          assert.isUndefined(stopping.pollUnsafe())
          allowed = false
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(starting)
          const refused = yield* Fiber.join(stopping).pipe(Effect.flip)
          assert.strictEqual((refused as Error).message, "No longer allowed")
          assert.isFalse(ran)
        })
    )

    it.effect(
      "runs an operation inside one that holds its locks, and refuses one needing more",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const inside = operation<void>()({
            doing: "Deleting this game server",
            locks: () => [exclusive(server)],
            name: "test.delete",
            run: () => runOperation(changeDns, undefined, { user: null }),
          })
          // The deletion holds the whole server, so its DNS is covered.
          assert.strictEqual(
            yield* runOperation(inside, undefined, { user: person }),
            "changed"
          )

          const needsMore = operation<void>()({
            doing: "Changing its DNS",
            locks: () => [exclusive(serverDns)],
            name: "test.dnsOnly",
            run: () =>
              runOperation(
                operation<void>()({
                  doing: "Changing the Relay",
                  locks: () => [exclusive("relay:relay-one")],
                  name: "test.relay",
                  run: () => Effect.void,
                }),
                undefined,
                { user: null }
              ),
          })
          const died = yield* runOperation(needsMore, undefined, {
            user: person,
          }).pipe(Effect.exit)
          assert.isTrue(died._tag === "Failure")
          // Nothing it took is left held.
          assert.strictEqual(
            yield* runOperation(changeDns, undefined, { user: person }),
            "changed"
          )
        })
    )

    it.effect(
      "takes back a durable operation's locks after a restart, though it was recorded without them",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          // Left running by a Hearth that stopped.
          const deletion = yield* recordOperation({
            input: {
              attempt: 1,
              deletionId: "deletion-one",
              kind: "instance",
              relayId: "relay-one",
              resourceId: "alpha",
            },
            kind: "resource.delete",
            // Recorded before operations kept their locks: its definition
            // still says what it holds.
            version: 1,
          })
          yield* restoreLockingOperations

          const refused = yield* runOperation(changeDns, undefined, {
            user: person,
          }).pipe(Effect.flip)
          assert.strictEqual(
            refused.message,
            "Deleting this game server is in progress. Try again once it's done."
          )
          yield* finishOperation(deletion.id, "succeeded")
        }).pipe(TestClock.withLive)
    )
  })
})

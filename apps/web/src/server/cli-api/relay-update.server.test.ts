import { assert, layer } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import { exclusive, laneOccupants } from "@/operations/lanes"
import { inLanes } from "@/operations/operation"
import { relayPart } from "@/server/relay-operations.server"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertUser, selectRows } from "@/test/seed"

// `kiln relay update` changes only what it's given, so two people changing
// different parts of a Relay's address at once both keep their change.

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const relayId = "1".repeat(12)

describeMysql("changing a Relay's address from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect("keeps both of two changes made at once", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("admin", {
          emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)),
          role: "admin",
        })
        yield* insertRelay(relayId, {
          hostname: "old.relay.test",
          port: 4100,
          use_tls: true,
        })
        const { token } = yield* insertCliCredential("admin")
        const patch = (body: object) =>
          askCliApi(`/relays/${relayId}`, { body, method: "PATCH", token })

        // Both read the Relay before either may save, as two requests
        // arriving together do.
        const release = yield* Deferred.make<void>()
        const holding = yield* inLanes(
          "test.hold",
          "Holding this Relay's settings",
          [exclusive(relayPart(relayId, "settings"))],
          Deferred.await(release)
        ).pipe(Effect.forkChild)
        const hostname = yield* patch({ hostname: "new.relay.test" }).pipe(
          Effect.forkChild
        )
        const port = yield* patch({ port: 4200 }).pipe(Effect.forkChild)
        yield* Effect.promise(() =>
          vi.waitFor(() => {
            const waiting = [...laneOccupants.values()].filter(
              (occupant) => occupant.name === "relay.connection.update"
            )
            assert.strictEqual(waiting.length, 2)
          })
        )
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        for (const answer of [
          yield* Fiber.join(hostname),
          yield* Fiber.join(port),
        ]) {
          assert.strictEqual(answer.status, 200, answer.text)
        }

        const shown = yield* askCliApi(`/relays/${relayId}`, { token })
        assert.deepStrictEqual(shown.body?.address, {
          hostname: "new.relay.test",
          port: 4200,
        })
        const [row] = yield* selectRows<{ use_tls: number }>("relay")
        assert.strictEqual(Boolean(row?.use_tls), true)
      }).pipe(TestClock.withLive)
    )
  })
})

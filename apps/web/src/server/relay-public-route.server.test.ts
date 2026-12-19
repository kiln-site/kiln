import { assert, layer } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { afterAll, beforeEach, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import { databaseTableName } from "@/lib/database-config"
import { loadPersistedRelay } from "@/lib/relay-registry"
import { tryRelayPublicRoute } from "@/server/relay-public-route.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay } from "@/test/seed"

const relayId = "1".repeat(12)
const relayHost = "203.0.113.7"

// The Relay and the public route are the network boundaries: the Relay takes
// each trial step, and the route answers what the test says it does.
const relay = vi.hoisted(() => ({
  answer: "",
  steps: [] as Array<string>,
}))
const route = vi.hoisted(() => ({
  read: (_url: URL, _answer: string): string | null | Promise<string | null> =>
    null,
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    _operation: string,
    payload: { answer?: string; step: string }
  ) => {
    relay.steps.push(payload.step)
    if (payload.answer) relay.answer = payload.answer
    return { problem: null }
  },
}))

vi.mock("@/lib/relay-route-read.server", () => ({
  readRelayRoute: async (url: URL) => route.read(url, relay.answer),
}))

afterAll(() => disposeAppRuntime())

beforeEach(() => {
  relay.answer = ""
  relay.steps = []
  route.read = () => null
})

const tryRoute = Effect.fnUntraced(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId, {
    browser_origin: `https://${relayHost}:4100`,
    hostname: relayHost,
    port: 4100,
  })
  const saved = yield* Effect.promise(() => loadPersistedRelay(relayId))
  if (!saved) return yield* Effect.die("The Relay wasn't saved")
  const running = yield* Effect.forkChild(
    tryRelayPublicRoute(saved, { automatic: true })
  )
  // Its database write is real I/O, so time passes only as it waits.
  while (!running.pollUnsafe()) {
    yield* TestClock.adjust("2 seconds")
    yield* Effect.promise(() => new Promise(setImmediate))
  }
  return yield* Fiber.join(running)
})

describeMysql("Looking for a Relay's public route", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "does not probe a dial-out-only Relay even when it has a public address",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId, {
            hostname: relayHost,
            control_dial: "relay",
            control_fallback: false,
          })
          const saved = yield* Effect.promise(() => loadPersistedRelay(relayId))
          if (!saved) return yield* Effect.die("The Relay wasn't saved")
          route.read = () => {
            throw new Error("Unexpected direct connection")
          }
          const outcome = yield* tryRelayPublicRoute(saved, {
            automatic: false,
          })
          assert.strictEqual(outcome.status, "through-hearth")
        })
    )

    it.effect(
      "stops probing when a Relay becomes dial-out-only during a certificate trial",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          let restricted = false
          route.read = async (url, answer) => {
            if (restricted) throw new Error("Probed after dial in was disabled")
            if (url.protocol === "http:") return answer
            await Effect.runPromise(
              sql`UPDATE ${sql(databaseTableName("relay"))}
                    SET control_dial = 'relay', control_fallback = FALSE
                    WHERE id = ${relayId}`
            )
            restricted = true
            return null
          }

          const outcome = yield* tryRoute()
          assert.isTrue(restricted)
          assert.strictEqual(outcome.status, "through-hearth")
        })
    )

    it.effect(
      "leaves the Relay alone when port 80 leads to another machine",
      () =>
        Effect.gen(function* () {
          route.read = () => "404 from the machine that has the port"

          const outcome = yield* tryRoute()

          assert.strictEqual(outcome.status, "through-hearth")
          assert.deepStrictEqual(relay.steps, ["start", "stop"])
        })
    )
  })
})

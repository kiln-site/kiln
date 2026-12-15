import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber } from "effect"

import {
  exclusive,
  laneKeys,
  OperationLanes,
  shared,
} from "../operation-lanes.js"
import { operation, runOperation } from "./operation.js"

const serverId = "a".repeat(12)
const timer = { kind: "timer" } as const

describe("Relay operations", () => {
  it.effect(
    "dies naming what an operation inside another needs that it doesn't hold",
    () =>
      Effect.gen(function* () {
        const lanes = new OperationLanes()
        const inner = operation<void>()({
          name: "test.inner",
          locks: () => [exclusive(laneKeys.routes)],
          run: () => Effect.void,
        })
        const outer = operation<void>()({
          name: "test.outer",
          locks: () => [shared(laneKeys.instance(serverId))],
          run: () => runOperation(lanes, inner, undefined, timer),
        })

        const exit = yield* Effect.exit(
          runOperation(lanes, outer, undefined, timer)
        )
        expect(Exit.isFailure(exit) && String(exit.cause)).toContain(
          "test.inner needs relay:routes, which test.outer doesn't hold"
        )
      })
  )

  it.effect(
    "ends work overruled while it waited as superseded, without running it",
    () =>
      Effect.gen(function* () {
        const lanes = new OperationLanes()
        let wanted = "start"
        let ran = false
        const holding = yield* Deferred.make<void>()
        const before = yield* Effect.forkChild(
          lanes.run(
            {
              label: "instance.action",
              locks: [exclusive(laneKeys.instanceLifecycle(serverId))],
            },
            Deferred.await(holding)
          )
        )
        const start = operation<void>()({
          name: "test.start",
          locks: () => [exclusive(laneKeys.instanceLifecycle(serverId))],
          precondition: () => wanted === "start",
          run: () =>
            Effect.sync(() => {
              ran = true
            }),
        })
        const waiting = yield* Effect.forkChild(
          runOperation(lanes, start, undefined, timer)
        )
        yield* Effect.yieldNow
        wanted = "stop"
        yield* Deferred.succeed(holding, undefined)
        yield* Fiber.join(before)

        const exit = yield* Fiber.await(waiting)
        expect(ran).toBe(false)
        expect(
          Exit.isFailure(exit) && Exit.findErrorOption(exit)
        ).toMatchObject({
          value: { reason: "superseded" },
        })
      })
  )
})

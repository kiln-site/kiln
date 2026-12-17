import { layer } from "@effect/vitest"
import { Effect, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, expect } from "vite-plus/test"

import { promiseEffect } from "@/effect/promise"
import { disposeAppRuntime } from "@/effect/runtime"
import { systemOwner, systemSchedules } from "@/lib/system-schedules"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay } from "@/test/seed"
import { loadSchedules } from "./schedule-deployment.server"
import { startSystemSchedules } from "./system-schedules.server"

afterAll(() => disposeAppRuntime())

const remoteRelayId = "r".repeat(12)

describeMysql("Kiln automations' placement", () => {
  layer(TestDatabase)((it) => {
    // No Relay here reports Kiln's services, as when Hearth runs apart from
    // every Relay.
    it.effect("go on a Relay when none is Kiln's host", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRelay(remoteRelayId, { enabled: true })
        startSystemSchedules()
        const automations = yield* promiseEffect(loadSchedules).pipe(
          Effect.map((schedules) =>
            schedules.filter((schedule) => schedule.createdBy === systemOwner)
          ),
          Effect.repeat({
            schedule: Schedule.spaced("50 millis"),
            until: (found) => found.length === systemSchedules.length,
          }),
          Effect.timeout("30 seconds")
        )
        expect(
          new Set(
            automations.flatMap(({ targets }) =>
              targets.map((target) => target.relayId)
            )
          )
        ).toEqual(new Set([remoteRelayId]))
      }).pipe(TestClock.withLive)
    )
  })
})

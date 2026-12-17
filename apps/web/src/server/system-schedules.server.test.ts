import { layer } from "@effect/vitest"
import { nextScheduleOccurrence } from "@workspace/contracts/schedules"
import { Effect } from "effect"
import { afterAll, expect, it } from "vite-plus/test"

import { promiseEffect } from "@/effect/promise"
import { disposeAppRuntime } from "@/effect/runtime"
import {
  systemSchedules,
  systemCron,
  systemTiming,
} from "@/lib/system-schedules"
import { currentActingUser } from "@/operations/acting-user"
import { runOperation } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser } from "@/test/seed"
import { loadSchedules } from "./schedule-deployment.server"
import { validateScheduleReferences } from "./schedule-references.server"
import {
  changeSystemTiming,
  seedSystemSchedules,
} from "./system-schedules.server"

afterAll(() => disposeAppRuntime())

it("keeps the same interval across midnight at either end of each allowed time range", () => {
  for (const job of systemSchedules) {
    for (const interval of job.intervals) {
      for (const offset of [0, interval - 1]) {
        const cron = systemCron(job, interval, offset)
        const first = nextScheduleOccurrence(cron, Date.UTC(2026, 8, 2, 23, 59))
        const second = nextScheduleOccurrence(cron, first)
        expect(first.getUTCHours() * 60 + first.getUTCMinutes()).toBe(offset)
        expect(second.getTime() - first.getTime()).toBe(interval * 60000)
        expect(systemTiming(job, cron)).toEqual({ interval, offset })
      }
    }
  }
})

describeMysql("system schedules", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "seeds once, preserves approved timing across restarts and rejects unauthorized, stale and out-of-bounds edits",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertUser("owner", {
            role: "admin",
            emailVerifiedAt: new Date(1),
          })
          yield* insertUser("viewer", {
            role: "user",
            emailVerifiedAt: new Date(1),
          })
          const user = yield* currentActingUser("owner", null)
          const viewer = yield* currentActingUser("viewer", null)
          const seed = runOperation(seedSystemSchedules, undefined, {
            user: null,
          })
          yield* seed
          const job = systemSchedules[0]
          const input = { id: job.id, revision: 1, interval: 60, offset: 17 }
          expect(
            yield* Effect.flip(
              runOperation(changeSystemTiming, input, { user: viewer })
            )
          ).toBeInstanceOf(Error)
          for (const invalid of [
            { interval: 1, offset: 0 },
            { interval: 60, offset: 60 },
            { interval: 2880, offset: 1 },
          ]) {
            expect(
              yield* Effect.flip(
                runOperation(
                  changeSystemTiming,
                  { ...input, ...invalid },
                  { user }
                )
              )
            ).toBeInstanceOf(Error)
          }
          yield* runOperation(changeSystemTiming, input, { user })
          yield* seed
          expect(
            yield* Effect.flip(
              runOperation(changeSystemTiming, input, { user })
            )
          ).toBeInstanceOf(Error)
          const saved = yield* promiseEffect(loadSchedules)
          const rows = saved.filter((s) => s.id === job.id)
          expect(rows).toMatchObject([
            { cron: "17 * * * *", revision: 2, enabled: true },
          ])
          expect(() =>
            validateScheduleReferences(
              {
                id: "other",
                name: "Caller",
                actions: [
                  { id: "step", type: "run_schedule", referenceId: job.id },
                ],
              },
              saved
            )
          ).toThrow(/system schedule/i)
        })
    )
  })
})

import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { scheduleDefinitionSchema } from "@workspace/contracts/schedules"
import { disposeAppRuntime } from "@/effect/runtime"
import { afterAll, expect } from "vite-plus/test"

import {
  startHearthSchedule,
  interruptHearthSchedules,
} from "@/server/hearth-schedules.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, selectRows } from "@/test/seed"
import { jsonValue } from "@/server/schedule-deployment.server"
import { systemOwner, systemSchedules } from "@/lib/system-schedules"

afterAll(() => disposeAppRuntime())
describeMysql("Hearth schedule recovery", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "claims a missed occurrence just once and rejects stale definitions",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const relay = "r".repeat(12)
          const schedule = {
            ...scheduleDefinitionSchema.parse({
              id: "b985d284-602c-471b-98d2-e5c38efd7e21",
              enabled: true,
              revision: 2,
              cron: "daily",
              name: "Nightly",
              actions: [
                { id: "a4c1e6b9-2f7d-4c0a-8e35-7b9d2c6f1e44", type: "deploy" },
              ],
              targets: [
                {
                  id: "1".repeat(12),
                  name: "Shop",
                  kind: "app",
                  relayId: relay,
                },
              ],
            }),
            createdBy: "user-a",
          }
          yield* insertRows("schedule", {
            cron_expression: schedule.cron,
            created_at: 1,
            created_by: schedule.createdBy,
            id: schedule.id,
            name: schedule.name,
            revision: 2,
            updated_at: 1,
            hearth_next_run_at: 1,
          })
          const stale = yield* Effect.promise(() =>
            startHearthSchedule({ ...schedule, revision: 1 }, 1)
          )
          expect(stale).toBeUndefined()
          const claims = yield* Effect.promise(() =>
            Promise.all([
              startHearthSchedule(schedule, 1),
              startHearthSchedule(schedule, 1),
            ])
          )
          expect(claims.filter(Boolean)).toHaveLength(1)
          const rows = yield* selectRows<{ status: string }>("schedule_run")
          expect(rows.map((row) => row.status)).toEqual(["missed"])
        })
    )
    it.effect("lets Kiln's update wait for its next time after downtime", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const relay = "k".repeat(12)
        yield* insertRelay(relay)
        const job = systemSchedules.find(
          ({ actions }) => actions[0]?.type === "update_kiln"
        )!
        const schedule = {
          ...scheduleDefinitionSchema.parse({
            id: job.id,
            enabled: true,
            revision: 1,
            cron: job.cron,
            name: job.name,
            actions: job.actions,
            targets: [
              { id: relay, name: "Kiln", kind: "relay", relayId: relay },
            ],
          }),
          createdBy: systemOwner,
        }
        yield* insertRows("schedule", {
          cron_expression: schedule.cron,
          created_at: 1,
          created_by: systemOwner,
          id: schedule.id,
          name: schedule.name,
          revision: 1,
          updated_at: 1,
          hearth_next_run_at: 1,
        })
        // Overdue by much more than a minute, as after Hearth was down.
        yield* Effect.promise(() => startHearthSchedule(schedule, 1))
        const rows = yield* selectRows<{ status: string }>("schedule_run")
        expect(rows.map((row) => row.status)).toEqual(["missed"])
      })
    )
    it.effect(
      "interrupts unfinished Hearth work without disturbing an offline Relay's run",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          const relay = "r".repeat(12)
          yield* insertRelay(relay)
          for (const [id, relayId, status] of [
            ["a", null, "running"],
            ["b", relay, "running"],
            ["c", null, "succeeded"],
          ] as const) {
            yield* insertRows("schedule_run", {
              id,
              relay_id: relayId,
              schedule_id: "b985d284-602c-471b-98d2-e5c38efd7e21",
              scheduled_at: 1,
              created_at: 1,
              updated_at: 1,
              status,
              run_json: JSON.stringify({ status, finishedAt: 1 }),
            })
          }
          yield* interruptHearthSchedules()
          const rows = yield* selectRows<{
            id: string
            status: string
            run_json: unknown
          }>("schedule_run")
          for (const row of rows) {
            const status =
              row.id === "a"
                ? "interrupted"
                : row.id === "b"
                  ? "running"
                  : "succeeded"
            expect(row.status).toBe(status)
            expect(jsonValue(row.run_json)).toMatchObject({ status })
          }
        })
    )
  })
})

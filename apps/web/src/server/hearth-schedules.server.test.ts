import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vite-plus/test"

import { interruptHearthSchedules } from "@/server/hearth-schedules.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, selectRows } from "@/test/seed"
import { jsonValue } from "@/server/schedule-deployment.server"

describeMysql("Hearth schedule recovery", () => {
  layer(TestDatabase)((it) => {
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

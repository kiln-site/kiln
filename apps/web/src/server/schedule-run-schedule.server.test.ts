import { randomUUID } from "node:crypto"

import { layer } from "@effect/vitest"
import { scheduleDefinitionSchema } from "@workspace/contracts/schedules"
import { Effect } from "effect"
import { afterAll, expect, vi } from "vite-plus/test"

import { Database } from "@/effect/database"
import { RelayUnavailableError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { disposeAppRuntime } from "@/effect/runtime"
import { currentActingUser } from "@/operations/acting-user"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertUser } from "@/test/seed"
import { insertSchedule, loadSchedules } from "./schedule-deployment.server"
import { scheduleRunSchedule } from "./schedule-run-schedule.server"

const relayId = "a".repeat(12)
const child = scheduleDefinitionSchema.parse({
  id: randomUUID(),
  name: "Restart",
  revision: 1,
  cron: "0 3 * * *",
  actions: [{ type: "power", id: randomUUID(), action: "restart" }],
  targets: ["b", "c"].map((name) => ({
    kind: "app",
    id: name.repeat(12),
    name,
    relayId,
  })),
})
const run = {
  id: "ours",
  scheduleId: child.id,
  revision: 1,
  scheduledAt: 1,
  startedAt: 1,
  finishedAt: 1,
  status: "running",
  targetRuns: [],
}

let disconnect: () => void
const disconnected = new Promise<void>((resolve) => {
  disconnect = resolve
})
let offlineUntil = 0
vi.mock("@/lib/relay-connection", async (original) => ({
  ...(await original<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (_relay: unknown, operation: string) => {
    if (operation === "schedule.run") return run
    if (operation !== "schedule.overview") throw new Error("Relay offline")
    if (Date.now() < offlineUntil) {
      disconnect()
      throw RelayUnavailableError.make({ message: "Relay disconnected" })
    }
    const finished = {
      ...run,
      status: "succeeded",
      targetRuns: child.targets.map((target) => ({
        target,
        id: target.id,
        startedAt: 1,
        finishedAt: 2,
        attempts: [],
        error: null,
        status: "succeeded",
      })),
    }
    return {
      deployments: [],
      readAt: Date.now(),
      runs: [
        { ...finished, id: "another" },
        {
          ...finished,
          targetRuns: finished.targetRuns.map((target, i) =>
            i === 0 ? { ...target, status: "skipped_overlap" } : target
          ),
        },
      ],
    }
  },
}))

afterAll(() => disposeAppRuntime())

describeMysql("running another schedule", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "after a disconnect, reports our overlapping target even when another run succeeded",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId, { enabled: true })
          yield* insertUser("owner", {
            role: "admin",
            emailVerifiedAt: new Date(1),
          })
          const user = yield* currentActingUser("owner", null)
          const db = yield* Database
          yield* db.transaction("test.schedule", (tx) =>
            insertSchedule(tx, child, user.id, 1)
          )
          const result = yield* Effect.result(
            promiseEffect(async () => {
              vi.useFakeTimers({
                toFake: ["setTimeout", "clearTimeout", "Date"],
              })
              try {
                offlineUntil = Date.now() + 10_000
                const pending = scheduleRunSchedule(
                  {
                    action: {
                      id: randomUUID(),
                      type: "run_schedule",
                      referenceId: child.id,
                    },
                    scheduleId: randomUUID(),
                    runId: "parent",
                    caller: { user, initiator: "system" },
                    target: {
                      kind: "relay",
                      relayId,
                      id: "kiln-test",
                      name: "Kiln",
                    },
                  },
                  child.id
                )
                await Promise.all([
                  pending,
                  disconnected.then(() => vi.advanceTimersByTimeAsync(30_000)),
                ])
              } finally {
                vi.useRealTimers()
              }
            })
          )
          expect(result._tag).toBe("Failure")
          const [saved] = yield* promiseEffect(() => loadSchedules())
          expect(saved?.runs).toMatchObject([
            {
              id: run.id,
              targetRuns: [
                { status: "skipped_overlap" },
                { status: "succeeded" },
              ],
            },
          ])
        })
    )
  })
})

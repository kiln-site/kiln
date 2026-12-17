import { randomUUID } from "node:crypto"

import { layer } from "@effect/vitest"
import { scheduleExecutionIssue } from "@workspace/contracts/schedules"
import { Effect } from "effect"
import { afterAll, expect, it } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import {
  dueInventoriesEffect,
  finishDatabaseRefreshEffect,
  pendingDatabaseRefreshEffect,
  pendingMatchesEffect,
  saveSecurityScansPausedEffect,
} from "@/effect/security"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows } from "@/test/seed"
import { runOperationPromise } from "@/operations/operation"
import type { PersonScheduleStep } from "./schedule-actions.server"
import { scheduleSecurityScan } from "./schedule-security-scan.server"
import { refreshSecurity } from "./security.server"

// Kiln's own automations refresh as Hearth, with no person.
const requestSystemInventory = () =>
  runOperationPromise(
    refreshSecurity,
    { mode: "inventory", relayId: null },
    { user: null }
  )
const requestSystemDatabaseRefresh = () =>
  runOperationPromise(refreshSecurity, { mode: "database" }, { user: null })

const relayId = "a".repeat(12)
const step: PersonScheduleStep = {
  action: { type: "security_scan", id: randomUUID(), mode: "database" },
  caller: {
    initiator: "system",
    user: {
      email: "operator@example.test",
      emailVerified: true,
      id: "operator",
      isDevelopmentBypass: false,
      name: "Operator",
      role: "user",
      twoFactorEnabled: false,
    },
  },
  target: { id: relayId, kind: "node", name: "East", relayId },
  runId: randomUUID(),
  scheduleId: randomUUID(),
}

it("refuses a Relay-scoped database refresh and a non-admin targeting all of Kiln", async () => {
  const kiln = { ...step.target, kind: "relay" as const }
  expect(scheduleExecutionIssue([step.action], [step.target])).not.toBeNull()
  expect(scheduleExecutionIssue([step.action], [kiln])).toBeNull()
  await expect(scheduleSecurityScan(step)).rejects.toThrow()
  await expect(
    scheduleSecurityScan({ ...step, target: kiln })
  ).rejects.toThrow()
})

afterAll(() => disposeAppRuntime())

describeMysql("scheduled security refreshes", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "respects pauses and asks for a new host inventory without invalidating image matches",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* insertRelay(relayId, { enabled: true })
          yield* saveSecurityScansPausedEffect(false)
          expect(yield* Effect.promise(requestSystemDatabaseRefresh)).toBe(
            false
          )
          yield* insertRows(
            "security_sbom",
            ["host", "image"].map((key) => ({
              relay_id: relayId,
              sbom_key: key,
              document: "existing",
              collected_at: Date.now() - 10_000,
              matched_db: "123",
              matched_at: Date.now() - 1_000,
            }))
          )
          yield* saveSecurityScansPausedEffect(true)
          expect(yield* Effect.promise(requestSystemInventory)).toBe(false)
          expect(yield* Effect.promise(requestSystemDatabaseRefresh)).toBe(
            false
          )
          expect(yield* pendingDatabaseRefreshEffect()).toBeNull()
          expect(yield* dueInventoriesEffect(relayId)).toHaveLength(0)
          yield* saveSecurityScansPausedEffect(false)
          expect(yield* Effect.promise(requestSystemInventory)).toBe(true)
          expect(
            (yield* dueInventoriesEffect(relayId)).map((item) => item.sbomKey)
          ).toEqual(["host"])
          expect(yield* pendingMatchesEffect(123)).toHaveLength(0)
          expect(yield* Effect.promise(requestSystemDatabaseRefresh)).toBe(true)
          const requestedAt = yield* pendingDatabaseRefreshEffect()
          if (requestedAt === null) throw new Error("Missing refresh request")
          yield* finishDatabaseRefreshEffect(requestedAt - 1)
          expect(yield* pendingDatabaseRefreshEffect()).toBe(requestedAt)
          yield* finishDatabaseRefreshEffect(requestedAt)
          expect(yield* pendingDatabaseRefreshEffect()).toBeNull()
        })
    )
  })
})

import { layer } from "@effect/vitest"
import { Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { afterAll, expect } from "vite-plus/test"

import { promiseEffect } from "@/effect/promise"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import { deletePersistedRelayEffect } from "@/lib/relay-registry"
import {
  systemDeleteRefusal,
  systemOwner,
  systemSchedules,
  systemScheduleTargets,
} from "@/lib/system-schedules"
import { currentActingUser } from "@/operations/acting-user"
import { runOperation } from "@/operations/operation"
import { Database } from "@/effect/database"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, insertUser } from "@/test/seed"
import { loadSchedules } from "./schedule-deployment.server"
import {
  ensureSystemSchedules,
  refuseKilnAutomationChange,
} from "./system-schedules.server"

// Kiln's own automations are ordinary schedules Kiln owns. People may change
// when they run, within bounds, and turn them off, and nothing else: not
// what they do, what they target, or whether they exist.

const people = { current: null as AuthenticatedUser | null }

afterAll(() => disposeAppRuntime())

const kilnRelayId = "k".repeat(12)
const otherRelayId = "o".repeat(12)
const [releases] = systemSchedules
const ensureOn = (hostRelayId: string | null) =>
  runOperation(ensureSystemSchedules, { hostRelayId }, { user: null })
const ensure = ensureOn(kilnRelayId)
const automations = Effect.gen(function* () {
  const schedules = yield* promiseEffect(loadSchedules)
  return schedules.filter((schedule) => schedule.createdBy === systemOwner)
})
const saved = Effect.gen(function* () {
  const schedules = yield* promiseEffect(loadSchedules)
  return schedules.find((schedule) => schedule.id === releases!.id)!
})
// What saving the automation with `change` would be refused for, or null.
const refusal = (change: Record<string, unknown> | null) =>
  Effect.gen(function* () {
    const schedule = yield* saved
    const person = people.current!
    return yield* Effect.sync(() => {
      try {
        refuseKilnAutomationChange(
          schedule,
          change && { ...schedule, ...change },
          person
        )
        return null
      } catch (cause) {
        return String(cause)
      }
    })
  })

const setUp = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(kilnRelayId, { enabled: true })
  yield* insertUser("admin", { role: "admin", emailVerifiedAt: new Date(1) })
  yield* insertUser("person", { role: "user", emailVerifiedAt: new Date(1) })
  people.current = yield* currentActingUser("admin", null)
})

describeMysql("Kiln automations", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "are created once, keep a chosen time and being turned off, and get back what was changed underneath them",
      () =>
        Effect.gen(function* () {
          yield* setUp
          yield* ensure
          expect(
            (yield* automations).map(({ actions, targets }) => ({
              actions,
              targets: targets.map(({ kind }) => kind),
            }))
          ).toEqual(
            expect.arrayContaining(
              systemSchedules.map((job) => ({
                actions: job.actions,
                targets: systemScheduleTargets(job, kilnRelayId).map(
                  ({ kind }) => kind
                ),
              }))
            )
          )
          expect(yield* saved).toMatchObject({
            actions: releases!.actions,
            createdBy: systemOwner,
            cron: releases!.cron,
            enabled: true,
            targets: [{ id: kilnRelayId, kind: "relay", relayId: kilnRelayId }],
          })

          // A time someone chose within the bounds stays.
          const db = yield* Database
          expect(yield* refusal({ cron: "7 */2 * * *" })).toBeNull()
          yield* db.execute(
            "test.chooseTime",
            `UPDATE ${databaseTableName("schedule")} SET cron_expression = ? WHERE id = ?`,
            ["7 */2 * * *", releases!.id]
          )
          yield* ensure
          expect((yield* saved).cron).toBe("7 */2 * * *")

          // Turned off, it stays off.
          yield* db.execute(
            "test.turnOff",
            `UPDATE ${databaseTableName("schedule")} SET enabled = FALSE, hearth_next_run_at = 0 WHERE id = ?`,
            [releases!.id]
          )
          expect(yield* ensure).toMatchObject({ changed: false })
          expect((yield* saved).enabled).toBe(false)

          // Removing the Kiln Relay's target or the step, or deleting it,
          // outside the editor is put back, still off.
          for (const table of ["schedule_action", "schedule_target"])
            yield* db.execute(
              "test.tamper",
              `DELETE FROM ${databaseTableName(table)} WHERE schedule_id = ?`,
              [releases!.id]
            )
          yield* db.execute(
            "test.tamper",
            `UPDATE ${databaseTableName("schedule")} SET deleted_at = 1 WHERE id = ?`,
            [releases!.id]
          )
          yield* ensure
          expect(yield* saved).toMatchObject({
            actions: releases!.actions,
            cron: "7 */2 * * *",
            enabled: false,
            targets: [{ id: kilnRelayId, kind: "relay" }],
          })
        })
    )

    it.effect(
      "wait for Kiln's host, then stay on their Relay until it's gone",
      () =>
        Effect.gen(function* () {
          yield* setUp
          yield* insertRelay(otherRelayId, { enabled: true })
          // Until Hearth knows Kiln's host, there's nothing to put them on.
          expect(yield* ensureOn(null)).toEqual({
            changed: false,
            needsHost: true,
          })
          expect(yield* automations).toEqual([])

          yield* ensure
          // Kept where they are, with no need to ask for the host again.
          expect(yield* ensureOn(null)).toEqual({
            changed: false,
            needsHost: false,
          })
          expect(yield* ensureOn(otherRelayId)).toMatchObject({
            changed: false,
          })
          const relaysOf = Effect.map(automations, (schedules) => [
            ...new Set(
              schedules.flatMap(({ targets }) => targets.map((t) => t.relayId))
            ),
          ])
          expect(yield* relaysOf).toEqual([kilnRelayId])

          // One added since, as an upgrade adds them, joins the others
          // there without needing the host.
          const db = yield* Database
          for (const table of [
            "schedule_action",
            "schedule_target",
            "schedule_tag",
          ])
            yield* db.execute(
              "test.forgetAutomation",
              `DELETE FROM ${databaseTableName(table)} WHERE schedule_id = ?`,
              [releases!.id]
            )
          yield* db.execute(
            "test.forgetAutomation",
            `DELETE FROM ${databaseTableName("schedule")} WHERE id = ?`,
            [releases!.id]
          )
          expect(yield* ensureOn(null)).toEqual({
            changed: true,
            needsHost: false,
          })
          expect((yield* automations).map(({ id }) => id).sort()).toEqual(
            systemSchedules.map(({ id }) => id).sort()
          )
          expect(yield* relaysOf).toEqual([kilnRelayId])

          // Their Relay turned off, they need the host, and move to it.
          yield* db.execute(
            "test.disableRelay",
            `UPDATE ${databaseTableName("relay")} SET enabled = FALSE WHERE id = ?`,
            [kilnRelayId]
          )
          expect(yield* ensureOn(null)).toMatchObject({ needsHost: true })
          expect(yield* ensureOn(otherRelayId)).toMatchObject({
            changed: true,
          })
          expect(yield* relaysOf).toEqual([otherRelayId])

          // Their Relay deleted, schedules still load, and they come back
          // on the next host, one turned off still off.
          yield* db.execute(
            "test.turnOff",
            `UPDATE ${databaseTableName("schedule")} SET enabled = FALSE, hearth_next_run_at = 0 WHERE id = ?`,
            [releases!.id]
          )
          yield* deletePersistedRelayEffect(otherRelayId)
          expect(yield* automations).toEqual([])
          yield* db.execute(
            "test.enableRelay",
            `UPDATE ${databaseTableName("relay")} SET enabled = TRUE WHERE id = ?`,
            [kilnRelayId]
          )
          expect(yield* ensureOn(null)).toMatchObject({ needsHost: true })
          yield* ensure
          expect((yield* automations).map(({ id }) => id).sort()).toEqual(
            systemSchedules.map(({ id }) => id).sort()
          )
          expect(yield* relaysOf).toEqual([kilnRelayId])
          expect((yield* saved).enabled).toBe(false)
          const [clock] = yield* db.queryRows<
            RowDataPacket & { hearth_next_run_at: number | string }
          >(
            "test.clock",
            `SELECT hearth_next_run_at FROM ${databaseTableName("schedule")} WHERE id = ?`,
            [releases!.id]
          )
          expect(Number(clock?.hearth_next_run_at)).toBe(0)
        })
    )

    it.effect(
      "keep everyone's All instances where Kiln's is when that moves",
      () =>
        Effect.gen(function* () {
          yield* setUp
          yield* insertRelay(otherRelayId, { enabled: true })
          yield* ensure
          // Someone's own check of every instance, kept where Kiln's is.
          const id = "7d8f43a2-6a0e-4d36-9c11-3b1f4f5e2a10"
          const actionId = "7d8f43a2-6a0e-4d36-9c11-a00000000001"
          yield* insertRows("schedule", {
            cron_expression: "15 */3 * * *",
            created_at: 0,
            created_by: "admin",
            id,
            name: "Updates",
            revision: 1,
            updated_at: 0,
          })
          yield* insertRows("schedule_target", {
            created_at: 0,
            relay_id: kilnRelayId,
            schedule_id: id,
            target_id: kilnRelayId,
            target_kind: "all",
            target_name: "All instances",
          })
          yield* insertRows("schedule_action", {
            action_config: JSON.stringify({
              id: actionId,
              targetKeys: [`${kilnRelayId}:all:${kilnRelayId}`],
              type: "check_updates",
            }),
            action_type: "check_updates",
            created_at: 0,
            id: actionId,
            position: 0,
            schedule_id: id,
          })

          // Kiln's Relay turned off, Kiln's automations move, and it with
          // them.
          const db = yield* Database
          yield* db.execute(
            "test.disableRelay",
            `UPDATE ${databaseTableName("relay")} SET enabled = FALSE WHERE id = ?`,
            [kilnRelayId]
          )
          yield* ensureOn(otherRelayId)
          const mine = (yield* promiseEffect(loadSchedules)).find(
            (schedule) => schedule.id === id
          )
          expect(mine).toMatchObject({
            actions: [
              {
                id: actionId,
                targetKeys: [`${otherRelayId}:all:${otherRelayId}`],
                type: "check_updates",
              },
            ],
            cron: "15 */3 * * *",
            targets: [{ id: otherRelayId, kind: "all", relayId: otherRelayId }],
          })
        })
    )

    it.effect(
      "refuse deletion, other changes, timing out of bounds and other people",
      () =>
        Effect.gen(function* () {
          yield* setUp
          yield* ensure
          expect(yield* refusal(null)).toContain(systemDeleteRefusal)
          const refusals: Array<[Record<string, unknown>, RegExp]> = [
            [{ name: "Mine now" }, /Only its timing/],
            [
              {
                actions: [
                  ...releases!.actions,
                  { id: crypto.randomUUID(), type: "security_scan" },
                ],
              },
              /Only its timing/,
            ],
            // Every minute, and monthly.
            [{ cron: "* * * * *" }, /Choose a time/],
            [{ cron: "0 0 1 * *" }, /Choose a time/],
            // Daily but for a month, which fits until that month comes, and
            // a time picked anew whenever it's read.
            [{ cron: "0 4 * 1-11 *" }, /Choose a time/],
            [{ cron: "H/15 * * * *" }, /Choose a time/],
          ]
          for (const [change, refused] of refusals)
            expect(yield* refusal(change)).toMatch(refused)
          expect(yield* refusal({ cron: "0 * * * *" })).toBeNull()
          expect(yield* refusal({ enabled: false })).toBeNull()

          people.current = yield* currentActingUser("person", null)
          expect(yield* refusal({ cron: "0 * * * *" })).toMatch(/administrator/)
        })
    )
  })
})

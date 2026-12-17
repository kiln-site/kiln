import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, expect } from "vite-plus/test"

import { promiseEffect } from "@/effect/promise"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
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
import { insertRelay, insertUser } from "@/test/seed"
import { loadSchedules } from "./schedule-deployment.server"
import { removeSchedule, saveSchedule } from "./schedules"
import { ensureSystemSchedules } from "./system-schedules.server"

// Kiln's own automations are ordinary schedules Kiln owns. People may change
// when they run, within bounds, and nothing else: not what they do, what
// they target, or whether they exist or run at all.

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
const edit = (change: Record<string, unknown>) =>
  Effect.gen(function* () {
    const schedule = yield* saved
    return yield* Effect.flip(
      runOperation(
        saveSchedule,
        {
          actions: schedule.actions,
          continueOnFailure: schedule.continueOnFailure,
          cron: schedule.cron,
          enabled: schedule.enabled,
          id: schedule.id,
          name: schedule.name,
          revision: schedule.revision,
          targets: schedule.targets,
          ...change,
        },
        { user: people.current }
      )
    )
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
      "are created once, keep a chosen time, and get back what was changed underneath them",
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

          const schedule = yield* saved
          yield* runOperation(
            saveSchedule,
            {
              actions: schedule.actions,
              cron: "7 */2 * * *",
              enabled: true,
              id: schedule.id,
              name: schedule.name,
              revision: schedule.revision,
              targets: schedule.targets,
            },
            { user: people.current }
          )
          yield* ensure
          expect((yield* saved).cron).toBe("7 */2 * * *")

          // Removing the Kiln Relay's target or the step, or turning it off,
          // outside the editor is put back.
          const db = yield* Database
          for (const table of ["schedule_action", "schedule_target"])
            yield* db.execute(
              "test.tamper",
              `DELETE FROM ${databaseTableName(table)} WHERE schedule_id = ?`,
              [releases!.id]
            )
          yield* db.execute(
            "test.tamper",
            `UPDATE ${databaseTableName("schedule")} SET enabled = FALSE, deleted_at = 1 WHERE id = ?`,
            [releases!.id]
          )
          yield* ensure
          expect(yield* saved).toMatchObject({
            actions: releases!.actions,
            cron: "7 */2 * * *",
            enabled: true,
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

          // Their Relay turned off, they need the host, and move to it.
          const db = yield* Database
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
        })
    )

    it.effect(
      "refuse deletion, turning off, other changes, timing out of bounds and other people",
      () =>
        Effect.gen(function* () {
          yield* setUp
          yield* ensure
          const { id } = yield* saved
          expect(
            yield* Effect.flip(
              runOperation(removeSchedule, { id }, { user: people.current })
            )
          ).toMatchObject({ message: systemDeleteRefusal })
          const refusals: Array<[Record<string, unknown>, RegExp]> = [
            [{ enabled: false }, /turned off/],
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
          ]
          for (const [change, refusal] of refusals)
            expect(String(yield* edit(change))).toMatch(refusal)

          people.current = yield* currentActingUser("person", null)
          expect(String(yield* edit({ cron: "0 * * * *" }))).toMatch(
            /administrator/
          )

          expect(yield* saved).toMatchObject({
            actions: releases!.actions,
            cron: releases!.cron,
            enabled: true,
            name: releases!.name,
            revision: 1,
          })
        })
    )
  })
})

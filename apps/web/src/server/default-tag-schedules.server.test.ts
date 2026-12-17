import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, vi } from "vite-plus/test"

import { createAppRecordEffect } from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  defaultTagSchedulesSettingId,
  defaultTagSchedulesSettingKey,
} from "@/migrations/0130_default_tag_schedules"
import { databaseTableName } from "@/lib/database-config"
import { runOperation } from "@/operations/operation"
import { changeTags } from "@/server/tags.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRelay, insertRows, insertUser, selectRows } from "@/test/seed"
import { seedDefaultTagSchedules } from "./default-tag-schedules.server"

vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const alice: AuthenticatedUser = {
  id: "alice",
  name: "Alice",
  email: "alice@example.test",
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  status: "enabled",
  role: "admin",
  isDevelopmentBypass: false,
  twoFactorEnabled: false,
}
const relayId = "123456789abc"
const appId = "456789123abc"

// What migration 130 leaves every installation with.
const markPending = insertRows("setting", {
  id: defaultTagSchedulesSettingId,
  user_id: null,
  setting_key: defaultTagSchedulesSettingKey,
  setting_value: JSON.stringify({ state: "pending" }),
  created_at: 1,
  updated_at: 1,
})

const schedules = selectRows<{
  created_by: string
  deleted_at: number | null
  id: string
  name: string
}>("schedule")
const scheduleNamed = (name: string) =>
  Effect.map(schedules, (rows) => rows.find((row) => row.name === name)!)
const live = Effect.map(schedules, (rows) =>
  rows
    .filter((row) => row.deleted_at === null)
    .map((row) => row.name)
    .sort()
)

describeMysql("Kiln's tag schedules", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "are added once, beside tags already in use, and follow their tag",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* markPending
          yield* insertRelay(relayId, { enabled: 1 })
          // Someone already uses backup:daily for something of their own.
          yield* insertRows("tag", {
            id: "11111111-1111-4111-8111-111111111111",
            name: "backup:daily",
          })

          // Nobody to own them yet.
          yield* seedDefaultTagSchedules()
          assert.deepStrictEqual(yield* live, [])

          yield* insertUser("alice", {
            role: "admin",
            emailVerifiedAt: new Date(0),
          })
          yield* seedDefaultTagSchedules()
          assert.deepStrictEqual(yield* live, [
            "Hourly backups",
            "Weekly backups",
            "Weekly restart",
          ])
          const tags = yield* selectRows<{ id: string; name: string }>("tag")
          assert.sameMembers(
            tags.map((tag) => tag.name),
            ["backup:daily", "backup:hourly", "backup:weekly", "restart:weekly"]
          )
          assert.deepStrictEqual(yield* selectRows("schedule_target"), [])
          for (const row of yield* schedules)
            assert.strictEqual(row.created_by, "alice")

          // Deleting one, and its tag, sticks.
          const hourly = yield* scheduleNamed("Hourly backups")
          const sql = yield* SqlClient.SqlClient
          yield* sql`UPDATE ${sql(databaseTableName("schedule"))}
            SET deleted_at = 1 WHERE id = ${hourly.id}`
          const hourlyTag = tags.find((tag) => tag.name === "backup:hourly")!
          yield* runOperation(
            changeTags,
            { action: "delete", id: hourlyTag.id },
            { user: alice }
          )
          yield* seedDefaultTagSchedules()
          assert.deepStrictEqual(yield* live, [
            "Weekly backups",
            "Weekly restart",
          ])
          assert.sameMembers(
            (yield* selectRows<{ name: string }>("tag")).map((tag) => tag.name),
            ["backup:daily", "backup:weekly", "restart:weekly"]
          )

          // Tagging an App is all it takes for it to be backed up weekly.
          yield* createAppRecordEffect({
            appId,
            relayId,
            name: "Stats",
            createdBy: alice.id,
          })
          const weekly = tags.find((tag) => tag.name === "backup:weekly")!
          yield* runOperation(
            changeTags,
            {
              action: "assign",
              subjects: [appId],
              add: [weekly.id],
              remove: [],
            },
            { user: alice }
          )
          const targets = yield* selectRows<{
            schedule_id: string
            target_id: string
          }>("schedule_target")
          const weeklySchedule = yield* scheduleNamed("Weekly backups")
          assert.deepStrictEqual(
            targets.map(({ schedule_id, target_id }) => ({
              schedule_id,
              target_id,
            })),
            [{ schedule_id: weeklySchedule.id, target_id: appId }]
          )
        })
    )
  })
})

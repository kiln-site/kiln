import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTableName } from "@/lib/database-config"
import {
  defaultTagSchedulesSettingId,
  defaultTagSchedulesSettingKey,
} from "@/migrations/0130_default_tag_schedules"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser, selectRows } from "@/test/seed"
import { seedDefaultTagSchedules } from "./default-tag-schedules.server"
import { policyDefaults } from "@/migrations/0134_policy_defaults"
import { policyExamples } from "@/migrations/0135_policy_examples"
import { listTagEffects } from "./tags.server"

vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const user = (id: string, role: "admin" | "user"): AuthenticatedUser => ({
  id,
  name: id,
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  status: "enabled",
  role,
  isDevelopmentBypass: false,
  twoFactorEnabled: false,
})

describeMysql("What tags set off", () => {
  layer(TestDatabase)((it) => {
    it.effect("is told to administrators and nobody else", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertRows("setting", {
          id: defaultTagSchedulesSettingId,
          user_id: null,
          setting_key: defaultTagSchedulesSettingKey,
          setting_value: JSON.stringify({ state: "pending" }),
          created_at: 1,
          updated_at: 1,
        })
        yield* insertUser("alice", {
          role: "admin",
          emailVerifiedAt: new Date(0),
        })
        yield* seedDefaultTagSchedules()
        yield* policyDefaults.run
        yield* policyExamples.run
        const tags = yield* selectRows<{ id: string; name: string }>("tag")
        const tagId = (name: string) =>
          tags.find((tag) => tag.name === name)!.id
        const retention = {
          kind: "retention" as const,
          policy: {
            quantityLimit: 30,
            sizeLimitBytes: 100 * 1024 ** 3,
            retentionDays: 30,
            adminQuantityLimit: null,
            adminSizeLimitBytes: null,
            adminRetentionDays: null,
            minimumDays: null,
          },
        }
        // Only a tag's own variables, by name; never their values.
        for (const [id, kind, scope, name] of [
          ["v1", "tag", tagId("backup:daily"), "TOKEN"],
          ["v2", "tag", tagId("backup:daily"), "API_URL"],
          ["v3", "relay", "relay-1", "OTHER"],
        ] as const)
          yield* insertRows("shared_variable", {
            id,
            scope_kind: kind,
            scope_id: scope,
            name,
            ciphertext: "sealed",
            updated_at: 1,
          })
        const sql = yield* SqlClient.SqlClient
        const schedule = sql(databaseTableName("schedule"))
        yield* sql`UPDATE ${schedule} SET enabled = FALSE
          WHERE name = 'Weekly restart'`
        yield* sql`UPDATE ${schedule} SET deleted_at = 1
          WHERE name = 'Hourly backups'`

        const effects = yield* listTagEffects(user("alice", "admin"))
        assert.deepStrictEqual(effects, {
          [tagId("temp:instance")]: [
            {
              kind: "policy",
              name: "Require password on delete",
              excluded: true,
            },
          ],
          [tagId("backup:hourly")]: [retention],
          [tagId("backup:daily")]: [
            {
              kind: "schedule",
              cron: "0 2 * * *",
              enabled: true,
              name: "Daily backups",
              steps: ["backup"],
            },
            retention,
            { kind: "variables", names: ["API_URL", "TOKEN"] },
          ],
          [tagId("backup:weekly")]: [
            {
              kind: "schedule",
              cron: "0 4 * * 0",
              enabled: true,
              name: "Weekly backups",
              steps: ["backup"],
            },
            retention,
          ],
          [tagId("restart:weekly")]: [
            {
              kind: "schedule",
              cron: "0 5 * * 0",
              enabled: false,
              name: "Weekly restart",
              steps: ["restart"],
            },
          ],
        })
        // Schedules are administrators' business.
        assert.deepStrictEqual(yield* listTagEffects(user("bob", "user")), {})
      })
    )
  })
})

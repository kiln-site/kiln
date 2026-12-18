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
import {
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"
import { runOperationPromise } from "@/operations/operation"
import { seedDefaultTagSchedules } from "./default-tag-schedules.server"
import { policyDefaults } from "@/migrations/0134_policy_defaults"
import { policyExamples } from "@/migrations/0135_policy_examples"
import {
  applyInstallTags,
  changeTags,
  listCreationTags,
  listTagEffects,
} from "./tags.server"

vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))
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

describeMysql("Tags policies give new instances", () => {
  layer(TestDatabase)((it) => {
    it.effect("start with them, whoever creates them", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        const alice = user("alice", "admin")
        const bob = user("bob", "user")
        for (const person of [alice, bob])
          yield* insertUser(person.id, {
            role: person.role,
            emailVerifiedAt: new Date(0),
          })
        const [relay, elsewhere] = ["r", "s"].map((c) => c.repeat(12)) as [
          string,
          string,
        ]
        yield* insertRelay(relay)
        yield* insertRelay(elsewhere)
        const [prod, eu, mine] = ["prod", "eu", "mine"].map((name) => ({
          id: crypto.randomUUID(),
          name,
        })) as [Tag, Tag, Tag]
        yield* insertRows("tag", [prod, eu, mine])
        const rules = {
          enabled: true,
          deletion: null,
          move: null,
          access: null,
          finalBackup: false,
          preventDelete: false,
          cliHours: null,
        }
        yield* insertRows("security_policy", [
          {
            id: crypto.randomUUID(),
            revision: 1,
            target: "relay",
            subject: relay,
            definition: JSON.stringify({
              ...rules,
              name: "Relay",
              defaultTags: [prod.id],
            }),
          },
          {
            id: crypto.randomUUID(),
            revision: 1,
            target: "all",
            subject: "",
            definition: JSON.stringify({
              ...rules,
              name: "Everywhere",
              defaultTags: [eu.id],
            }),
          },
          {
            id: crypto.randomUUID(),
            revision: 1,
            target: "user",
            subject: bob.id,
            definition: JSON.stringify({
              ...rules,
              name: "Bob's",
              defaultTags: [mine.id],
            }),
          },
        ])
        const [byBob, chosen, there] = ["a", "b", "c"].map((c) =>
          c.repeat(12)
        ) as [string, string, string]
        yield* insertInstance(relay, byBob)
        yield* insertInstance(relay, chosen)
        yield* insertInstance(elsewhere, there)
        const install = (
          caller: AuthenticatedUser,
          id: string,
          tagIds?: string[]
        ) =>
          Effect.promise(() =>
            applyInstallTags({ user: caller }, [{ id, tags: [], tagIds }])
          )
        const tagsOf = (id: string) =>
          selectRows<{ tag_id: string; subject_id: string }>("tag_member").pipe(
            Effect.map((rows) =>
              rows
                .filter((m) => m.subject_id === id)
                .map(
                  (m) => [prod, eu, mine].find((t) => t.id === m.tag_id)!.name
                )
                .sort()
            )
          )

        // Whoever creates one gets every tag its policies give, even
        // someone who can't choose tags.
        assert.include(
          (yield* install(bob, byBob, [prod.id])).tagWarning,
          "Only platform administrators"
        )
        assert.deepStrictEqual(yield* tagsOf(byBob), ["eu", "mine", "prod"])
        // An administrator who chose its tags gets just those.
        assert.deepStrictEqual(yield* install(alice, chosen, [eu.id]), {})
        assert.deepStrictEqual(yield* tagsOf(chosen), ["eu"])
        assert.deepStrictEqual(yield* install(alice, there), {})
        assert.deepStrictEqual(yield* tagsOf(there), ["eu"])

        // Only someone who may create one there learns what it would get.
        const preview = (who: AuthenticatedUser) =>
          listCreationTags(who, { kind: "server", relayId: relay }).pipe(
            Effect.map((tags) => tags.map((t) => t.name)),
            Effect.catch(() => Effect.succeed("refused"))
          )
        assert.deepStrictEqual(yield* preview(alice), ["eu", "prod"])
        assert.strictEqual(yield* preview(bob), "refused")

        // A tag a policy gives can't be deleted from under it.
        const deleted = yield* Effect.promise(() =>
          runOperationPromise(
            changeTags,
            { action: "delete", id: prod.id },
            { user: alice }
          ).then(
            () => "deleted",
            (error: Error) => error.message
          )
        )
        assert.include(deleted, "Relay")
      })
    )
  })
})

type Tag = { id: string; name: string }

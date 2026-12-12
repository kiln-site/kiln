import { assert, layer } from "@effect/vitest"
import { appEnvironmentVariables, defaultAppConfig } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"
import {
  createAppRecordEffect,
  loadAppConfigEffect,
  deleteAppRecordEffect,
} from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { runOperation } from "@/operations/operation"
import {
  changeLink,
  deploymentValues,
  valueLibrary,
} from "@/server/shared-values.server"
import { changeVariable, revealValue } from "@/server/value-catalog.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser, insertRelay, selectRows } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)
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
const bob: AuthenticatedUser = { ...alice, id: "bob", role: "user" }
const relayId = "123456789abc",
  appId = "456789123abc"
const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId, { enabled: 1 })
  yield* insertUser("alice", { role: "admin", emailVerifiedAt: new Date(0) })
  yield* insertUser("bob", { emailVerifiedAt: new Date(0) })
  yield* createAppRecordEffect({
    appId,
    relayId,
    name: "Stats",
    createdBy: alice.id,
  })
})

describeMysql("Shared values", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keeps personal values private and refuses personal links, even for their owner",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { id } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "personal", id: alice.id },
              name: "TOKEN",
              value: "unique-secret",
            },
            { user: alice }
          )
          const ref = { id, field: "value" as const }
          assert.notInclude(
            JSON.stringify(yield* valueLibrary(alice)),
            "unique-secret"
          )
          assert.notInclude(
            JSON.stringify(yield* selectRows("shared_variable")),
            "unique-secret"
          )
          assert.notInclude(JSON.stringify(yield* valueLibrary(bob)), id)
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(revealValue, ref, { user: bob })
            )
          )
          assert.equal(
            yield* runOperation(revealValue, ref, { user: alice }),
            "unique-secret"
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeLink,
                { appId, relayId, name: "KEY", source: ref },
                { user: alice }
              )
            )
          )
        })
    )
    it.effect(
      "resolves the selected source at deploy and protects it until its App is gone",
      () =>
        Effect.gen(function* () {
          yield* seed
          const { id } = yield* runOperation(
            changeVariable,
            {
              action: "create",
              scope: { kind: "relay", id: relayId },
              name: "TOKEN",
              value: "original",
            },
            { user: alice }
          )
          const source = { id, field: "value" as const }
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(revealValue, source, { user: bob })
            )
          )
          yield* runOperation(
            changeLink,
            { appId, relayId, name: "API_TOKEN", source },
            { user: alice }
          )
          const deploy = deploymentValues(relayId, appId, defaultAppConfig)
          assert.equal(
            appEnvironmentVariables((yield* deploy).environment).get(
              "API_TOKEN"
            ),
            "original"
          )
          yield* runOperation(
            changeVariable,
            { action: "replace", id, value: "rotated" },
            { user: alice }
          )
          assert.equal(
            appEnvironmentVariables((yield* deploy).environment).get(
              "API_TOKEN"
            ),
            "rotated"
          )
          assert.notInclude(
            (yield* loadAppConfigEffect(relayId, appId))?.config.environment ??
              "",
            "rotated"
          )
          assert.equal((yield* valueLibrary(alice)).links[0]?.appName, "Stats")
          const remove = runOperation(
            changeVariable,
            { action: "delete", id },
            { user: alice }
          )
          assert.isTrue(yield* Effect.isFailure(remove))
          yield* deleteAppRecordEffect(relayId, appId)
          yield* remove
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(revealValue, source, { user: alice })
            )
          )
        })
    )
  })
})

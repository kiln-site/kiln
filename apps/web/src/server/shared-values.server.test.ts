import { assert, layer } from "@effect/vitest"
import { appEnvironmentVariables, defaultAppConfig } from "@workspace/contracts"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { createAppRecordEffect } from "@/effect/managed-apps"
import { disposeAppRuntime } from "@/effect/runtime"
import { appValueLinks } from "@/effect/value-links"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { transferResourceOwnershipEffect } from "@/lib/platform-access"
import { runOperation } from "@/operations/operation"
import { changeAppConfig } from "@/server/app-access"
import {
  changeLink,
  deploymentValues,
  valueLibrary,
} from "@/server/shared-values.server"
import { changeVariable, revealValue } from "@/server/value-catalog.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertRelay,
  insertRows,
  insertUser,
  selectRows,
} from "@/test/seed"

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

const giveBobAppManagement = Effect.gen(function* () {
  const accessId = crypto.randomUUID()
  yield* insertGrant({
    id: accessId,
    userId: bob.id,
    resourceType: "relay",
    resourceId: relayId,
    relayId,
  })
  yield* insertRows("access_selection", {
    access_id: accessId,
    selection_kind: "permission",
    selection_key: "app.manage",
  })
})

describeMysql("Shared values", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keeps a Personal value encrypted and to its owner, whoever manages or takes over the App",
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
          const other = "bbbbbbbbbbbb"
          yield* createAppRecordEffect({
            appId: other,
            relayId,
            createdBy: alice.id,
            name: "Other",
          })
          const deploy = (target: string) =>
            deploymentValues(relayId, target, defaultAppConfig).pipe(
              Effect.map((config) =>
                appEnvironmentVariables(config.environment).get("TOKEN")
              )
            )
          const grant = { name: "TOKEN", source: ref }
          yield* runOperation(
            changeLink,
            { appId, relayId, ...grant },
            { user: alice }
          )
          assert.equal(yield* deploy(appId), "unique-secret")
          assert.isUndefined(yield* deploy(other))

          yield* giveBobAppManagement
          // Bob can manage this App but cannot reveal Alice's Personal value.
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                revealValue,
                {
                  id: appId,
                  field: "environment",
                  ...grant,
                },
                { user: bob }
              )
            )
          )
          const transfer = transferResourceOwnershipEffect(alice, {
            resourceType: "app",
            resourceId: appId,
            relayId,
            userId: bob.id,
          })
          assert.include((yield* Effect.flip(transfer)).message, "TOKEN")
          yield* runOperation(
            changeLink,
            { appId, relayId, name: "TOKEN", source: null },
            { user: alice }
          )
          yield* transfer
          assert.isUndefined(yield* deploy(appId))
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeLink,
                { appId, relayId, ...grant },
                { user: alice }
              )
            )
          )
          assert.isTrue(
            yield* Effect.isFailure(
              runOperation(
                changeAppConfig,
                {
                  appId,
                  relayId,
                  config: { environment: "TOKEN={{ var.TOKEN }}" },
                  environmentEdits: { release: [], approve: [grant] },
                },
                { user: alice }
              )
            )
          )
          assert.isEmpty(yield* appValueLinks(appId))
        })
    )
  })
})

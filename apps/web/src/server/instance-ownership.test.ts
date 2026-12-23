import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"

import type { AuthenticatedUser } from "@/lib/auth-session"
import { transferResourceOwnershipEffect } from "@/lib/platform-access"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertUser,
  selectRows,
} from "@/test/seed"

const now = Date.UTC(2026, 8, 9)
const relayId = "1".repeat(12)
const instanceId = "a".repeat(12)
const input = {
  relayId,
  resourceType: "instance" as const,
  resourceId: instanceId,
  userId: "recipient",
}

// The session still says Platform Admin; the database says otherwise.
const actor: AuthenticatedUser = {
  id: "actor",
  email: "actor@example.test",
  emailVerified: false,
  emailVerifiedAt: null,
  manuallyVerifiedAt: "2026-09-08T00:00:00Z",
  legacyVerificationRecordedAt: null,
  status: "enabled",
  name: "Actor",
  role: "admin",
  isDevelopmentBypass: false,
  twoFactorEnabled: false,
}

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(now)
  const verified = { manuallyVerifiedAt: new Date("2026-09-08T00:00:00Z") }
  yield* insertUser("actor", { role: "user", ...verified })
  yield* insertUser("owner", verified)
  yield* insertUser("recipient", verified)
  yield* insertRelay(relayId, { created_by: "someone" })
  yield* insertInstance(relayId, instanceId, { owner_id: "owner" })
  yield* insertGrant({
    userId: "recipient",
    relayId,
    resourceType: "instance",
    resourceId: instanceId,
    role: "viewer",
    state: "active",
  })
})

const instanceOwner = Effect.map(
  selectRows<{ owner_id: string | null }>("instance"),
  ([instance]) => instance?.owner_id
)

describeMysql("ownership transfer fresh authority", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "rejects a demoted administrator who does not currently own the instance",
      () =>
        Effect.gen(function* () {
          yield* seed

          const error = yield* transferResourceOwnershipEffect(
            actor,
            input
          ).pipe(Effect.flip)

          assert.include(error.message, "Only the game server owner")
          assert.strictEqual(yield* instanceOwner, "owner")
        })
    )
  })
})

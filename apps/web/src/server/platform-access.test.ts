import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"

import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  acceptPlatformInvitationEffect,
  assignPlatformAccessEffect,
  removePlatformAccessEffect,
} from "@/lib/platform-access"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser, selectRows } from "@/test/seed"

const now = Date.UTC(2026, 7, 23, 12)

const insertMember = (id: string, role: string) =>
  insertUser(id, {
    role,
    status: "enabled",
    emailVerifiedAt: new Date(now - 60_000),
  })

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* TestClock.setTime(now)
})

const roles = Effect.map(
  selectRows<{ id: string; role: string | null }>("user"),
  (users) => Object.fromEntries(users.map((user) => [user.id, user.role]))
)

describeMysql("platform access changes", () => {
  layer(TestDatabase)((it) => {
    it.effect("protects the last platform administrator", () =>
      Effect.gen(function* () {
        yield* seed
        yield* insertMember("admin-one", "admin")

        const error = yield* removePlatformAccessEffect({
          actingUserId: "admin-one",
          developmentBypass: false,
          targetUserId: "admin-one",
        }).pipe(Effect.flip)

        assert.include(error.message, "Platform Admin is required")
        assert.deepEqual(yield* roles, { "admin-one": "admin" })
      })
    )

    it.effect(
      "rechecks the assigning administrator inside the transaction",
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* insertMember("admin", "admin")
          yield* insertMember("former-admin", "user")
          yield* insertMember("operator", "user")

          const error = yield* assignPlatformAccessEffect({
            accessType: "platform_admin",
            actingUserId: "former-admin",
            developmentBypass: false,
            userId: "operator",
          }).pipe(Effect.flip)

          assert.include(error.message, "Only a platform administrator")
          assert.strictEqual((yield* roles).operator, "user")
        })
    )

    it.effect(
      "gives no role for someone else's, an expired or a used invitation",
      () =>
        Effect.gen(function* () {
          const actor = {
            id: "invitee",
            email: "invitee@example.test",
            role: "user",
            isDevelopmentBypass: false,
          } as AuthenticatedUser
          const tokenHash = "a".repeat(64)
          for (const [invitation, refusal] of [
            [{ user_id: "admin" }, "invited account"],
            [{ expires_at: now }, "invalid or has expired"],
            [{ accepted_at: now - 1 }, "invalid or has expired"],
          ] as const) {
            yield* seed
            yield* insertMember("admin", "admin")
            yield* insertMember(actor.id, "user")
            yield* insertRows("invitation", {
              id: "invite",
              token_hash: tokenHash,
              email: actor.email,
              user_id: actor.id,
              access_type: "platform_admin",
              invited_by: "admin",
              expires_at: now + 60_000,
              created_at: now - 60_000,
              ...invitation,
            })

            const error = yield* acceptPlatformInvitationEffect(
              actor,
              tokenHash
            ).pipe(Effect.flip)

            assert.include(error.message, refusal)
            assert.strictEqual((yield* roles)[actor.id], "user")
          }
        })
    )
  })
})

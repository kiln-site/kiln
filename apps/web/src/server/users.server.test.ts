import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  getUserAccessHandler,
  getUserProfileHandler,
  listManagedUsersHandler,
} from "@/server/users.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertInstance, insertRelay, insertUser } from "@/test/seed"

afterAll(() => disposeAppRuntime())

const sessionUser = (id: string): AuthenticatedUser => ({
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: "2026-01-01T00:00:00.000Z",
  id,
  isDevelopmentBypass: false,
  name: id,
  role: "user",
  status: "enabled",
  twoFactorEnabled: false,
})

const admin: AuthenticatedUser = { ...sessionUser("admin"), role: "admin" }

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertUser("admin", {
    role: "admin",
    emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
  })
  yield* insertUser("member")
  yield* insertUser("invited")
})

describeMysql("platform users", () => {
  layer(TestDatabase)((it) => {
    it.effect("only platform administrators can list users", () =>
      Effect.gen(function* () {
        yield* seed
        const result = yield* Effect.exit(
          Effect.tryPromise(() =>
            listManagedUsersHandler(sessionUser("member"), {
              offset: 0,
              limit: 50,
            })
          )
        )
        assert.isTrue(result._tag === "Failure")
      })
    )

    it.effect("only platform administrators can read a user's access", () =>
      Effect.gen(function* () {
        yield* seed
        const result = yield* Effect.exit(
          Effect.tryPromise(() =>
            getUserAccessHandler(sessionUser("member"), "invited")
          )
        )
        assert.isTrue(result._tag === "Failure")
      })
    )

    it.effect("only platform administrators can read a user's profile", () =>
      Effect.gen(function* () {
        yield* seed
        const result = yield* Effect.exit(
          Effect.tryPromise(() =>
            getUserProfileHandler(sessionUser("member"), "member")
          )
        )
        assert.isTrue(result._tag === "Failure")
      })
    )

    // The dialog offers only what the account operations would accept.
    it.effect("a profile blocks what Kiln refuses to do to the person", () =>
      Effect.gen(function* () {
        yield* seed
        yield* insertRelay("RELAY1")
        yield* insertInstance("RELAY1", "server000001", { owner_id: "member" })
        const self = yield* Effect.promise(() =>
          getUserProfileHandler(admin, "admin")
        )
        assert.strictEqual(
          self.actions.changeStatus,
          "You can't disable your own account"
        )
        assert.strictEqual(self.actions.remove, "You can't remove yourself")
        const owner = yield* Effect.promise(() =>
          getUserProfileHandler(admin, "member")
        )
        assert.strictEqual(owner.actions.changeStatus, true)
        assert.strictEqual(owner.actions.remove, "Transfer what they own first")
        assert.deepEqual(
          owner.resources.map((resource) => [
            resource.scope.resourceId,
            resource.hold,
          ]),
          [["server000001", "owner"]]
        )
        // An unverified administrator doesn't count toward the one Kiln
        // keeps, so "admin", the only verified one, can't be disabled.
        yield* insertUser("second", { role: "admin" })
        const second = yield* Effect.promise(() =>
          getUserProfileHandler(admin, "second")
        )
        assert.strictEqual(second.actions.changeStatus, true)
        const last = yield* Effect.promise(() =>
          getUserProfileHandler({ ...admin, id: "second" }, "admin")
        )
        assert.strictEqual(
          last.actions.changeStatus,
          "Kiln needs at least one enabled, verified Kiln Admin"
        )
      })
    )
  })
})

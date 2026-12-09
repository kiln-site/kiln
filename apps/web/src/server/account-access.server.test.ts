import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import {
  authenticateCliTokenEffect,
  issueCliDeviceCodeEffect,
  pollCliDeviceTokenEffect,
} from "@/effect/cli-access"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { runOperation } from "@/operations/operation"
import {
  approveCliAuthorizationOperation,
  revokeAccountSessionsOperation,
  revokeCliCredentialOperation,
} from "@/server/account-access.server"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser, selectRows } from "@/test/seed"

// Before the imports below load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

const now = Date.UTC(2026, 9, 31)
const verifiedAt = new Date("2026-10-30T00:00:00Z")

// A person as their request saw them, signed in and eligible.
const person = (id: string, role: "admin" | "user" = "user") =>
  ({
    email: `${id}@example.test`,
    emailVerified: true,
    id,
    isDevelopmentBypass: false,
    manuallyVerifiedAt: verifiedAt.toISOString(),
    name: id,
    role,
    status: "enabled",
    twoFactorEnabled: false,
  }) satisfies AuthenticatedUser

const seedPeople = (...ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    yield* TestClock.setTime(now)
    for (const id of ids) {
      yield* insertUser(id, { manuallyVerifiedAt: verifiedAt })
    }
  })

const insertSession = (id: string, userId: string) =>
  insertRows("session", {
    id,
    token: `token-${id}`,
    userId,
    expiresAt: new Date(now + 60_000),
    createdAt: new Date(now - 60_000),
    updatedAt: new Date(now - 60_000),
  })

const remainingSessions = selectRows<{ id: string }>("session").pipe(
  Effect.map((rows) => rows.map((row) => row.id))
)

const signOutEverywhere = (user: AuthenticatedUser, userId: string) =>
  runOperation(revokeAccountSessionsOperation, { userId }, { user })

const requestCli = issueCliDeviceCodeEffect({
  baseUrl: new URL("https://hearth.example.test"),
  ipAddress: null,
  name: "Agent CLI",
  userAgent: null,
})

const approve = (user: AuthenticatedUser, userCode: string) =>
  runOperation(
    approveCliAuthorizationOperation,
    { duration: "1d", mode: "full_access", userCode },
    { user }
  )

describeMysql("account access operations", () => {
  layer(TestDatabase)((it) => {
    it.effect("only its owner can unlink a CLI, which then stops working", () =>
      Effect.gen(function* () {
        yield* seedPeople("alice", "root")
        const device = yield* requestCli
        const { credentialId } = yield* approve(
          person("alice"),
          device.userCode
        )
        const { accessToken } = yield* pollCliDeviceTokenEffect(
          device.deviceCode
        )

        // Not even an administrator unlinks another person's CLI.
        const foreign = yield* runOperation(
          revokeCliCredentialOperation,
          { credentialId },
          { user: person("root", "admin") }
        ).pipe(Effect.flip)
        assert.strictEqual((foreign as { code?: string }).code, "not_found")
        const still = yield* authenticateCliTokenEffect(accessToken)
        assert.strictEqual(still.credentialId, credentialId)

        yield* runOperation(
          revokeCliCredentialOperation,
          { credentialId },
          { user: person("alice") }
        )
        const revoked = yield* authenticateCliTokenEffect(accessToken).pipe(
          Effect.flip
        )
        assert.isDefined(revoked)
      })
    )

    it.effect(
      "only the person or a platform administrator signs them out everywhere",
      () =>
        Effect.gen(function* () {
          yield* seedPeople("alice", "bob", "root")
          yield* insertSession("alice-laptop", "alice")
          yield* insertSession("alice-phone", "alice")
          yield* insertSession("bob-laptop", "bob")

          const refused = yield* signOutEverywhere(person("bob"), "alice").pipe(
            Effect.flip
          )
          assert.include(String(refused), "Platform administrator required")
          assert.sameMembers(yield* remainingSessions, [
            "alice-laptop",
            "alice-phone",
            "bob-laptop",
          ])

          // A disabled administrator keeps their role and session, but not
          // the right to sign others out.
          const disabledAdmin = yield* signOutEverywhere(
            { ...person("root", "admin"), status: "disabled" },
            "alice"
          ).pipe(Effect.flip)
          assert.include(String(disabledAdmin), "Your account is disabled")
          assert.sameMembers(yield* remainingSessions, [
            "alice-laptop",
            "alice-phone",
            "bob-laptop",
          ])

          const byAdmin = yield* signOutEverywhere(
            person("root", "admin"),
            "alice"
          )
          assert.sameMembers(byAdmin?.sessionIds ?? [], [
            "alice-laptop",
            "alice-phone",
          ])
          assert.sameMembers(yield* remainingSessions, ["bob-laptop"])

          yield* signOutEverywhere(person("bob"), "bob")
          assert.deepStrictEqual(yield* remainingSessions, [])
        })
    )
  })
})

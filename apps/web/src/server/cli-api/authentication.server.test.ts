import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser } from "@/test/seed"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

const verified = { emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)) }

describeMysql("the CLI API's authentication", () => {
  layer(TestDatabase)((it) => {
    it.effect("refuses a request without a credential it knows", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("person", verified)
        const revoked = yield* insertCliCredential("person", {
          revokedAt: Date.UTC(2026, 0, 2),
        })

        for (const token of [undefined, "kiln_cli_unknown", revoked.token]) {
          const answer = yield* askCliApi("/whoami", token ? { token } : {})
          assert.strictEqual(answer.status, 401)
          assert.strictEqual(answer.body?._tag, "CliUnauthenticated")
        }
      })
    )

    it.effect("refuses an account that is disabled or unverified", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("disabled", { ...verified, status: "disabled" })
        yield* insertUser("unverified")

        for (const person of ["disabled", "unverified"]) {
          const { token } = yield* insertCliCredential(person)
          const answer = yield* askCliApi("/whoami", { token })
          assert.strictEqual(answer.status, 403)
          assert.strictEqual(answer.body?._tag, "CliForbidden")
        }
      })
    )

    // auth-coverage.test.ts checks every changing endpoint is behind this.
    it.effect("refuses a read-only credential a change", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        yield* insertUser("person", verified)
        const { token } = yield* insertCliCredential("person", {
          mode: "read_only",
        })

        // One it could change would answer that there is no such instance.
        const answer = yield* askCliApi(`/instances/${"a".repeat(12)}/power`, {
          body: { action: "stop" },
          method: "POST",
          token,
        })
        assert.strictEqual(answer.status, 403)
        assert.strictEqual(answer.body?._tag, "CliForbidden")
      })
    )
  })
})

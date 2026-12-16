import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"

import {
  approveCliAuthorizationEffect,
  authenticateCliTokenEffect,
  issueCliDeviceCodeEffect,
  pollCliDeviceTokenEffect,
  type CliPrincipal,
} from "@/effect/cli-access"
import { CliAccessError } from "@/effect/errors"
import { databaseTableName } from "@/lib/database-config"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows, insertUser, selectRows } from "@/test/seed"

vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`)

const principal: CliPrincipal = {
  credentialId: "12345678-1234-4123-8123-123456789abc",
  mode: "full_access",
  user: {
    email: "agent@example.test",
    emailVerified: true,
    id: "user-123",
    isDevelopmentBypass: false,
    name: "Agent",
    role: "user",
    twoFactorEnabled: false,
  },
}

const now = Date.UTC(2026, 8, 9)
const manuallyVerifiedAt = new Date("2026-09-08T00:00:00Z")

// Links a CLI through the device flow the way `kiln login` does.
const linkCli = Effect.gen(function* () {
  const device = yield* issueCliDeviceCodeEffect({
    baseUrl: new URL("https://hearth.example.test"),
    ipAddress: null,
    name: "Agent CLI",
    userAgent: null,
  })
  const { credentialId } = yield* approveCliAuthorizationEffect({
    duration: "1d",
    mode: "full_access",
    user: {
      ...principal.user,
      emailVerified: false,
      manuallyVerifiedAt: manuallyVerifiedAt.toISOString(),
    },
    userCode: device.userCode,
  })
  const { accessToken } = yield* pollCliDeviceTokenEffect(device.deviceCode)
  return { accessToken, credentialId }
})

const setUserStatus = (status: "enabled" | "disabled") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`UPDATE ${sql(databaseTableName("user"))} SET status = ${status} WHERE id = ${principal.user.id}`
  })

describeMysql("CLI identity eligibility", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "limits write links from issuance even when the CLI requests a longer duration",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* TestClock.setTime(now)
          yield* insertUser(principal.user.id, {
            emailVerified: false,
            manuallyVerifiedAt,
          })
          const policy = {
            id: "8e96b08d-20e9-4df7-b893-080602c450ec",
            revision: 1,
            target: "user",
            subject: principal.user.id,
            name: "Agent",
            deletion: null,
            move: null,
            access: null,
            preventDelete: false,
            finalBackup: false,
            cliHours: 2,
          }
          yield* insertRows("security_policy", {
            id: policy.id,
            revision: 1,
            target: policy.target,
            subject: policy.subject,
            definition: JSON.stringify(policy),
          })
          // A stricter account-wide limit explicitly excludes this account.
          const global = {
            ...policy,
            id: "11f1e854-fcb1-40d1-b0c9-761d167bf6ac",
            target: "accounts",
            subject: "",
            exclude: [{ target: "user", subject: principal.user.id }],
            cliHours: 1,
          }
          yield* insertRows("security_policy", {
            id: global.id,
            revision: 1,
            target: global.target,
            subject: global.subject,
            definition: JSON.stringify(global),
          })
          const { accessToken, credentialId } = yield* linkCli
          yield* TestClock.setTime(now + 7199999)
          assert.strictEqual(
            (yield* authenticateCliTokenEffect(accessToken)).credentialId,
            credentialId
          )
          yield* TestClock.setTime(now + 7200001)
          assert.instanceOf(
            yield* authenticateCliTokenEffect(accessToken).pipe(Effect.flip),
            CliAccessError
          )
        })
    )
    it.effect(
      "preserves the credential while disabled and resumes after enabling",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* TestClock.setTime(now)
          yield* insertUser(principal.user.id, {
            emailVerified: false,
            manuallyVerifiedAt,
          })
          const { accessToken, credentialId } = yield* linkCli
          yield* setUserStatus("disabled")

          const disabled = yield* authenticateCliTokenEffect(accessToken).pipe(
            Effect.flip
          )

          assert.instanceOf(disabled, CliAccessError)
          assert.strictEqual((disabled as CliAccessError).code, "forbidden")
          const [stored] = yield* selectRows<{
            id: string
            last_used_at: number | null
            revoked_at: number | null
          }>("cli_credential")
          assert.deepInclude(stored, {
            id: credentialId,
            last_used_at: null,
            revoked_at: null,
          })

          yield* setUserStatus("enabled")
          const resumed = yield* authenticateCliTokenEffect(accessToken)

          assert.strictEqual(resumed.credentialId, credentialId)
          assert.isFalse(resumed.user.emailVerified)
          const [used] = yield* selectRows<{ last_used_at: number | null }>(
            "cli_credential"
          )
          assert.strictEqual(Number(used?.last_used_at), now)
        })
    )

    // The hint only chooses which account the page offers first: the CLI
    // is linked as whoever approves it, and says so.
    it.effect(
      "links the CLI as the account that approves it, not the hinted one",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          yield* TestClock.setTime(now)
          yield* insertUser(principal.user.id, { manuallyVerifiedAt })
          const device = yield* issueCliDeviceCodeEffect({
            accountHint: "someone-else@example.test",
            baseUrl: new URL("https://hearth.example.test"),
            ipAddress: null,
            name: "Agent CLI",
            userAgent: null,
          })
          assert.strictEqual(
            new URL(device.verificationUriComplete).searchParams.get("account"),
            "someone-else@example.test"
          )
          yield* approveCliAuthorizationEffect({
            duration: "1d",
            mode: "read_only",
            user: {
              ...principal.user,
              manuallyVerifiedAt: manuallyVerifiedAt.toISOString(),
            },
            userCode: device.userCode,
          })

          const token = yield* pollCliDeviceTokenEffect(device.deviceCode)

          assert.deepStrictEqual(token.account, {
            email: `${principal.user.id}@example.test`,
            name: principal.user.id,
          })
          const linked = yield* authenticateCliTokenEffect(token.accessToken)
          assert.strictEqual(linked.user.id, principal.user.id)
        })
    )
  })
})

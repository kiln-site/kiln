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
import { seedPolicy } from "@/migrations/0132_security_policies"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser } from "@/test/seed"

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
          yield* seedPolicy({ ...policy, exclude: [] })
          // A stricter account-wide limit explicitly excludes this account.
          const global = {
            ...policy,
            id: "11f1e854-fcb1-40d1-b0c9-761d167bf6ac",
            target: "accounts",
            subject: "",
            exclude: [{ target: "user", subject: principal.user.id }],
            cliHours: 1,
          }
          yield* seedPolicy(global)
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
      "refuses the link of a disabled account, and takes it again once enabled",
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

          yield* setUserStatus("enabled")
          assert.strictEqual(
            (yield* authenticateCliTokenEffect(accessToken)).credentialId,
            credentialId
          )
        })
    )
  })
})

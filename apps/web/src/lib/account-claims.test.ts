import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import {
  issueManualAccountClaim,
  redeemAccountClaim,
  redeemInvitedAccount,
} from "@/lib/account-claims"
import { invitationLinkKey } from "@/lib/invitation-link-key"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertRows,
  insertUser,
  insertWorkspace,
  selectRows,
} from "@/test/seed"

// Better Auth only supplies the password hasher here.
vi.mock("@/lib/auth", () => ({
  auth: {
    $context: Promise.resolve({
      password: { hash: async () => "hashed-password" },
    }),
  },
}))
vi.stubEnv("KILN_URL", "https://kiln.example.test")
vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"s".repeat(32)}`)
afterAll(() => vi.unstubAllEnvs())

const email = "recipient@example.test"
const input = { displayName: "Recipient", password: "a-safe-password" }
const at = new Date(Date.UTC(2026, 0, 1))
const invitationId = "7d1f4b8e-2a3c-4d5e-8f90-1a2b3c4d5e6f"

const passwords = Effect.map(
  selectRows<{ password: string | null; userId: string }>("account"),
  (rows) =>
    rows.filter((row) => row.userId === "recipient").map((row) => row.password)
)

const seedRecipient = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertUser("recipient", { email, emailVerified: false })
  yield* insertUser("admin", { role: "admin", manuallyVerifiedAt: at })
})

const seedInvitation = (fields: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    yield* seedRecipient
    yield* insertRows("invitation", {
      id: invitationId,
      token_hash: "0".repeat(64),
      email,
      user_id: "recipient",
      access_type: "relay_creator",
      invited_by: "admin",
      expires_at: Date.now() + 60_000,
      created_at: Date.now() - 60_000,
      ...fields,
    })
  })

const existingPassword = insertRows("account", {
  id: "existing",
  accountId: "recipient",
  providerId: "credential",
  userId: "recipient",
  password: "existing-hash",
  createdAt: at,
  updatedAt: at,
})

const redeem = (key: string) =>
  Effect.tryPromise(() =>
    redeemInvitedAccount({ ...input, invitation: { id: invitationId, key } })
  )

// Each of these links sets an account's password without signing in, so one
// that works when it shouldn't gives the account away.
describeMysql("links that set up an account", () => {
  layer(TestDatabase)((it) => {
    it.effect("never replace a password the account already has", () =>
      Effect.gen(function* () {
        yield* seedRecipient
        const { token } = yield* Effect.promise(() =>
          issueManualAccountClaim({ userId: "recipient", actorId: "admin" })
        )
        yield* existingPassword
        yield* Effect.flip(
          Effect.tryPromise(() => redeemAccountClaim({ ...input, token }))
        )
        expect(yield* passwords).toEqual(["existing-hash"])

        yield* seedInvitation()
        yield* existingPassword
        yield* Effect.flip(redeem(invitationLinkKey(invitationId, "email")))
        expect(yield* passwords).toEqual(["existing-hash"])
      })
    )

    it.effect("work only with an open invitation's own key", () =>
      Effect.gen(function* () {
        const key = invitationLinkKey(invitationId, "email")
        yield* seedInvitation()
        yield* Effect.flip(redeem("k".repeat(43)))
        for (const closed of [
          { cancelled_at: Date.now() },
          { expires_at: Date.now() - 1 },
        ]) {
          yield* seedInvitation(closed)
          yield* Effect.flip(redeem(key))
        }
        expect(yield* passwords).toEqual([])
      })
    )

    it.effect(
      "don't give what others set up to whoever else invited them",
      () =>
        Effect.gen(function* () {
          const others = {
            invitation: insertRows("invitation", {
              id: "a-second-invitation",
              token_hash: "1".repeat(64),
              email,
              user_id: "recipient",
              access_type: "relay_creator",
              invited_by: "another",
              expires_at: Date.now() + 60_000,
              created_at: Date.now(),
            }),
            workspace: insertWorkspace([
              { role: "owner", userId: "recipient" },
            ]),
          }
          for (const [given, set] of Object.entries(others))
            for (const [invitedBy, purpose, works] of [
              ["someone", "share", false],
              ["someone", "email", true],
              ["admin", "share", false],
            ] as const) {
              yield* seedInvitation({ invited_by: invitedBy })
              yield* insertUser("someone")
              yield* set
              yield* Effect.ignore(
                redeem(invitationLinkKey(invitationId, purpose))
              )
              expect(
                (yield* passwords).length,
                `${invitedBy} ${purpose}, ${given}`
              ).toBe(works ? 1 : 0)
            }
        })
    )

    it.effect("count as proof of the mailbox only when emailed to it", () =>
      Effect.gen(function* () {
        for (const [purpose, proven] of [
          ["share", false],
          ["email", true],
        ] as const) {
          yield* seedInvitation()
          yield* redeem(invitationLinkKey(invitationId, purpose))
          const recipient = (yield* selectRows<{
            emailVerifiedAt: Date | null
            id: string
          }>("user")).find(({ id }) => id === "recipient")
          expect(recipient?.emailVerifiedAt !== null).toBe(proven)
        }
      })
    )
  })
})

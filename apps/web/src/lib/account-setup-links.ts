import { createHash, randomBytes, randomUUID } from "node:crypto"

import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import type { DatabaseTransaction } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"
import { kilnPublicUrl } from "@/lib/environment"

// Links that set up an account someone else made: once, for whoever holds
// one, until it expires. `account-claims.ts` redeems them.

export const setupTokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex")

/**
 * How its holder comes to be trusted with the address: Kiln emailed it there,
 * or whoever made it vouches for them.
 */
export type SetupProof = "email" | "manual"

// A locking read, so it sees a credential another transaction committed
// after this one's snapshot was taken, rather than setting up the account
// twice.
export const hasCredentials = (
  transaction: DatabaseTransaction,
  userId: string
) =>
  Effect.all([
    transaction.queryRows<RowDataPacket>(
      `SELECT id FROM ${databaseTable("account")} WHERE userId = ? LIMIT 1 LOCK IN SHARE MODE`,
      [userId]
    ),
    transaction.queryRows<RowDataPacket>(
      `SELECT id FROM ${databaseTable("passkey")} WHERE userId = ? LIMIT 1 LOCK IN SHARE MODE`,
      [userId]
    ),
  ]).pipe(
    Effect.map(([accounts, passkeys]) => accounts.length + passkeys.length > 0)
  )

/** Saves a link's token, which is known to nobody but its holder. */
export const insertSetupToken = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    readonly actorId: string | null
    readonly lifetimeMs: number
    readonly method: SetupProof
    readonly userId: string
  }
) {
  const id = randomUUID()
  const token = randomBytes(32).toString("hex")
  const now = yield* Clock.currentTimeMillis
  const expiresAt = now + input.lifetimeMs
  yield* transaction.execute(
    `INSERT INTO ${databaseTable("account_claim")} (id, user_id, token_hash, proof_method, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.userId,
      setupTokenHash(token),
      input.method,
      input.actorId,
      expiresAt,
      now,
    ]
  )
  yield* transaction.execute(
    `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at) VALUES (?, 'account.claim.issued', ?, ?)`,
    [
      input.userId,
      JSON.stringify({
        actorId: input.actorId,
        claimId: id,
        method: input.method,
      }),
      now,
    ]
  )
  return { expiresAt, id, token }
})

/**
 * Refuses a link that only a person vouches for when the account already has
 * a workspace: one a connector or an administrator made for whoever reads
 * that mailbox. Anyone may invite an address, and holding their own link to
 * it mustn't give them what was set up for its owner.
 */
export const requireTrustedSetup = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: { readonly userId: string; readonly vouchedBy: string | null }
) {
  const [member] = yield* transaction.queryRows(
    `SELECT 1 FROM ${databaseTable("workspace_member")}
      WHERE user_id = ? AND state = 'active' LIMIT 1 LOCK IN SHARE MODE`,
    [input.userId]
  )
  if (!member) return
  const [administrator] = yield* transaction.queryRows(
    `SELECT 1 FROM ${databaseTable("user")} WHERE id = ? AND role = 'admin'`,
    [input.vouchedBy ?? ""]
  )
  if (!administrator)
    return yield* Effect.fail(
      new Error(
        "This account has a workspace, so set it up from the sign-in page instead: choose Claim an invited account."
      )
    )
})

export function setupUrl(token: string, returnPath?: string): string {
  const url = new URL("/claim", kilnPublicUrl())
  url.searchParams.set("token", token)
  if (returnPath) url.searchParams.set("redirect", returnPath)
  return url.toString()
}

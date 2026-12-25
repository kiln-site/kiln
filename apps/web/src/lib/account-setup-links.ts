import { createHash, randomBytes, randomUUID } from "node:crypto"

import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import type { DatabaseTransaction } from "@/effect/database"
import {
  memberTable,
  workspaceHoldsSql,
  workspaceTable,
} from "@/effect/workspaces"
import { isAccountEnabled, type AccountPolicy } from "@/lib/account-policy"
import { databaseTable } from "@/lib/database-config"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { developmentBypassEnabled, kilnPublicUrl } from "@/lib/environment"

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
 * Refuses a link that only a person vouches for when someone else gave the
 * account a workspace, access or a platform role, or invited it to any, which
 * is for whoever reads that mailbox. Anyone may invite an address, and holding
 * their own link to it mustn't give them what others set up for its owner. A
 * platform administrator may vouch for anyone.
 */
export const requireTrustedSetup = Effect.fnUntraced(function* (
  transaction: DatabaseTransaction,
  input: {
    /** Who made the link. */
    readonly invitedBy: string | null
    readonly userId: string
    /** Them too, when nobody else could have passed it on. */
    readonly vouchedBy: string | null
  }
) {
  if (input.vouchedBy === developmentBypassUserId && developmentBypassEnabled())
    return
  // An access grant is only active before then when an administrator accepted
  // it for them. Everyone's own workspace is theirs from the start, with
  // nothing in it.
  const [held] = yield* transaction.queryRows(
    `SELECT 1 FROM ${databaseTable("user")} person
       LEFT JOIN (${memberTable()} member
                  JOIN ${workspaceTable()} workspace
                    ON workspace.id = member.workspace_id)
         ON member.user_id = person.id
        AND (member.state = 'active' OR NOT (member.invited_by <=> ?))
        AND (NOT (workspace.home_of <=> person.id)
             OR ${workspaceHoldsSql("workspace")})
       LEFT JOIN ${databaseTable("access_grant")} access
         ON access.user_id = person.id AND access.state = 'active'
       LEFT JOIN ${databaseTable("invitation")} invitation
         ON invitation.user_id = person.id
        AND NOT (invitation.invited_by <=> ?)
        AND invitation.accepted_at IS NULL AND invitation.revoked_at IS NULL
        AND invitation.declined_at IS NULL AND invitation.cancelled_at IS NULL
        AND invitation.expires_at > ?
      WHERE person.id = ?
        AND (person.role IN ('admin', 'relay_creator')
             OR member.user_id IS NOT NULL OR access.user_id IS NOT NULL
             OR invitation.user_id IS NOT NULL)
      LIMIT 1 LOCK IN SHARE MODE`,
    [
      input.vouchedBy,
      input.invitedBy,
      yield* Clock.currentTimeMillis,
      input.userId,
    ]
  )
  // What it was given to own stays its own after the access that came with it.
  const [owned] = yield* transaction.queryRows(
    `SELECT 1 FROM ${databaseTable("relay")} WHERE created_by = ?
     UNION ALL SELECT 1 FROM ${databaseTable("instance")} WHERE owner_id = ?
     UNION ALL SELECT 1 FROM ${databaseTable("database")} WHERE owner_id = ?
     UNION ALL SELECT 1 FROM ${databaseTable("app")} WHERE owner_id = ?
     LIMIT 1`,
    Array.from({ length: 4 }, () => input.userId)
  )
  if (!held && !owned) return
  const [administrator] = yield* transaction.queryRows<
    RowDataPacket & AccountPolicy
  >(
    `SELECT status, statusExpiresAt FROM ${databaseTable("user")}
      WHERE id = ? AND role = 'admin'`,
    [input.vouchedBy ?? ""]
  )
  if (!administrator || !isAccountEnabled(administrator))
    return yield* Effect.fail(
      new Error(
        "Someone else gave this account access too, so set it up from the sign-in page: choose Claim an invited account. If this Kiln can't send email, ask an administrator for a link."
      )
    )
})

export function setupUrl(token: string, returnPath?: string): string {
  const url = new URL("/claim", kilnPublicUrl())
  url.searchParams.set("token", token)
  if (returnPath) url.searchParams.set("redirect", returnPath)
  return url.toString()
}

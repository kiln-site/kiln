import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"

// The accounts on a source whose pushes deploy apps on their own. With none,
// any push does. Each is named by its provider and the ID that provider
// gives it, which outlives a rename; the login is how it read when added.

/** Where a source's repositories live. GitHub is the only one so far. */
export type SourceProvider = "github"

export interface SourceTrustedAccount {
  /** The provider's own ID for the account, as text. */
  id: string
  login: string
  provider: SourceProvider
}

interface TrustedAccountRow extends RowDataPacket {
  account_id: string
  connection_id: string
  login: string
  provider: SourceProvider
}

function table() {
  return databaseTable("source_trusted_account")
}

/** Every source's trusted accounts, by source, oldest first. */
export const loadSourceTrustedAccountsEffect = Effect.fn(
  "sources.trustedAccounts.load"
)(function* (connectionId?: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<TrustedAccountRow>(
    "sources.trustedAccounts.load",
    `SELECT connection_id, provider, account_id, login
       FROM ${table()}
      ${connectionId === undefined ? "" : "WHERE connection_id = ?"}
      ORDER BY created_at, account_id`,
    connectionId === undefined ? [] : [connectionId]
  )
  const bySource = new Map<string, Array<SourceTrustedAccount>>()
  for (const row of rows) {
    const accounts = bySource.get(row.connection_id) ?? []
    accounts.push({
      id: row.account_id,
      login: row.login,
      provider: row.provider,
    })
    bySource.set(row.connection_id, accounts)
  }
  return bySource
})

/** Trusts an account, or refreshes its login if it already is. */
export const insertSourceTrustedAccountEffect = Effect.fn(
  "sources.trustedAccounts.insert"
)(function* (input: {
  account: SourceTrustedAccount
  addedBy: string
  connectionId: string
}) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  yield* database.execute(
    "sources.trustedAccounts.insert",
    `INSERT INTO ${table()}
       (connection_id, provider, account_id, login, added_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE login = VALUES(login)`,
    [
      input.connectionId,
      input.account.provider,
      input.account.id,
      input.account.login,
      input.addedBy,
      now,
    ]
  )
})

export const deleteSourceTrustedAccountEffect = Effect.fn(
  "sources.trustedAccounts.delete"
)(function* (input: {
  connectionId: string
  id: string
  provider: SourceProvider
}) {
  const database = yield* Database
  yield* database.execute(
    "sources.trustedAccounts.delete",
    `DELETE FROM ${table()}
      WHERE connection_id = ? AND provider = ? AND account_id = ?`,
    [input.connectionId, input.provider, input.id]
  )
})

/**
 * Whether a push by this account deploys on its own: anyone's does while
 * the source trusts no one.
 */
export function sourceTrustsAccount(
  trusted: ReadonlyArray<SourceTrustedAccount>,
  actor: { id: string; provider: SourceProvider } | null
): boolean {
  if (trusted.length === 0) return true
  if (actor === null) return false
  return trusted.some(
    (account) => account.provider === actor.provider && account.id === actor.id
  )
}

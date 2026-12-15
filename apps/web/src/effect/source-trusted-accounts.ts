import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database } from "@/effect/database"
import { ResourceNotFoundError } from "@/effect/errors"
import { databaseTable } from "@/lib/database-config"

// Whose pushes deploy a source's apps on their own: the accounts it trusts,
// and its repositories' admins and maintainers when it allows them. With
// neither, any push does. Each account is named by its provider and the ID
// that provider gives it, which outlives a rename; the login is how it read
// when added.

/** Where a source's repositories live. GitHub is the only one so far. */
export type SourceProvider = "github"

export interface SourceTrustedAccount {
  /** When it was trusted, in milliseconds. */
  addedAt: number
  /** The provider's own ID for the account, as text. */
  id: string
  login: string
  provider: SourceProvider
}

interface TrustedAccountRow extends RowDataPacket {
  account_id: string
  connection_id: string
  created_at: number | string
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
    `SELECT connection_id, provider, account_id, login, created_at
       FROM ${table()}
      ${connectionId === undefined ? "" : "WHERE connection_id = ?"}
      ORDER BY created_at, account_id`,
    connectionId === undefined ? [] : [connectionId]
  )
  const bySource = new Map<string, Array<SourceTrustedAccount>>()
  for (const row of rows) {
    const accounts = bySource.get(row.connection_id) ?? []
    accounts.push({
      addedAt: Number(row.created_at),
      id: row.account_id,
      login: row.login,
      provider: row.provider,
    })
    bySource.set(row.connection_id, accounts)
  }
  return bySource
})

interface TrustPolicyRow extends RowDataPacket {
  account_id: string | null
  created_at: number | string | null
  login: string | null
  provider: SourceProvider | null
  trust_maintainers: boolean | number
}

/**
 * Whose pushes a source trusts, read as one: a change to its accounts and
 * its maintainers switch together can't be seen half made.
 */
export const loadSourceTrustPolicyEffect = Effect.fn(
  "sources.trustPolicy.load"
)(function* (connectionId: string) {
  const database = yield* Database
  const rows = yield* database.queryRows<TrustPolicyRow>(
    "sources.trustPolicy.load",
    `SELECT source.trust_maintainers, account.provider, account.account_id,
            account.login, account.created_at
       FROM ${databaseTable("github_connection")} source
       LEFT JOIN ${table()} account ON account.connection_id = source.id
      WHERE source.id = ?
      ORDER BY account.created_at, account.account_id`,
    [connectionId]
  )
  const [first] = rows
  if (!first) {
    return yield* ResourceNotFoundError.make({
      message: "The app's GitHub source was removed; choose another",
      resource: "github_connection",
    })
  }
  return {
    accounts: rows.flatMap((row): Array<SourceTrustedAccount> =>
      row.account_id === null || row.provider === null || row.login === null
        ? []
        : [
            {
              addedAt: Number(row.created_at),
              id: row.account_id,
              login: row.login,
              provider: row.provider,
            },
          ]
    ),
    trustMaintainers: Boolean(first.trust_maintainers),
  }
})

/** Trusts an account, or refreshes its login if it already is. */
export const insertSourceTrustedAccountEffect = Effect.fn(
  "sources.trustedAccounts.insert"
)(function* (input: {
  account: Omit<SourceTrustedAccount, "addedAt">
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

/** Whether the source's repositories' maintainers deploy on push. */
export const saveSourceTrustMaintainersEffect = Effect.fn(
  "sources.trustMaintainers.save"
)(function* (connectionId: string, trustMaintainers: boolean) {
  const database = yield* Database
  yield* database.execute(
    "sources.trustMaintainers.save",
    `UPDATE ${databaseTable("github_connection")}
        SET trust_maintainers = ?
      WHERE id = ?`,
    [trustMaintainers, connectionId]
  )
})

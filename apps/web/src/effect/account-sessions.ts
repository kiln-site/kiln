import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { Database } from "@/effect/database"
import { databaseTable } from "@/lib/database-config"
import {
  advanceSubjectAcrossEnabledRelaysEffect,
  type AuthorizationRevisionChange,
} from "@/lib/authorization-revision"

interface AccountSessionRow extends RowDataPacket {
  created_at: Date
  expires_at: Date
  id: string
  ip_address: string | null
  user_agent: string | null
}

interface ActiveSessionRow extends RowDataPacket {
  id: string
}

export interface AccountSessionSummary {
  createdAt: string
  expiresAt: string
  id: string
  ipAddress: string | null
  userAgent: string | null
}

export const listAccountSessionsEffect = Effect.fn("auth.sessions.list")(
  function* (userId: string) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const rows = yield* database.queryRows<AccountSessionRow>(
      "auth.sessions.list",
      `SELECT id,
              createdAt AS created_at,
              expiresAt AS expires_at,
              ipAddress AS ip_address,
              userAgent AS user_agent
         FROM ${databaseTable("session")}
        WHERE userId = ?
          AND expiresAt > ?
        ORDER BY createdAt DESC`,
      [userId, new Date(now)]
    )

    return rows.map((row): AccountSessionSummary => ({
      createdAt: row.created_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      id: row.id,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
    }))
  }
)

export interface RevokedSessions extends AuthorizationRevisionChange {
  sessionIds: Array<string>
}

/**
 * Ends one of a person's sessions, or all of them, and advances their
 * revision so Relays drop what those sessions opened. Null when there was
 * none to end. Callers wake delivery and announce the ended sessions after
 * it commits (`announceRevokedSessions`).
 */
const revokeSessionsEffect = (
  span: string,
  userId: string,
  sessionId: string | null
) =>
  Effect.gen(function* () {
    const database = yield* Database
    return yield* database.transaction(span, (transaction) =>
      Effect.gen(function* () {
        const match = sessionId === null ? "" : " AND id = ?"
        const params = sessionId === null ? [userId] : [userId, sessionId]
        const sessions = yield* transaction.queryRows<ActiveSessionRow>(
          `SELECT id FROM ${databaseTable("session")}
            WHERE userId = ?${match} FOR UPDATE`,
          params
        )
        if (!sessions.length) return null
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("session")} WHERE userId = ?${match}`,
          params
        )
        const sessionIds = sessions.map((session) => session.id)
        const change = yield* advanceSubjectAcrossEnabledRelaysEffect(
          transaction,
          userId,
          sessionIds.map((loginSessionId) => ({
            kind: "login_session" as const,
            loginSessionId,
          }))
        )
        return { ...change, sessionIds } satisfies RevokedSessions
      })
    )
  })

export const revokeAccountSessionEffect = Effect.fn("auth.sessions.revoke")(
  function* (userId: string, sessionId: string) {
    return yield* revokeSessionsEffect(
      "auth.sessions.revoke",
      userId,
      sessionId
    )
  }
)

/** Signs a person out everywhere. */
export const revokeAccountSessionsEffect = Effect.fn("auth.sessions.revokeAll")(
  function* (userId: string) {
    return yield* revokeSessionsEffect("auth.sessions.revokeAll", userId, null)
  }
)

export const accountSessionActiveEffect = Effect.fn(
  "auth.sessions.realtimeValidate"
)(function* (userId: string, sessionId: string) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const rows = yield* database.queryRows<ActiveSessionRow>(
    "auth.sessions.realtimeValidate",
    `SELECT id
       FROM ${databaseTable("session")}
      WHERE id = ?
        AND userId = ?
        AND expiresAt > ?
      LIMIT 1`,
    [sessionId, userId, new Date(now)]
  )
  return rows[0]?.id === sessionId
})

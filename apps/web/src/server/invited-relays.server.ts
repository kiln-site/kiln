import type { RowDataPacket } from "mysql2/promise"
import { Clock, Effect } from "effect"

import { Database } from "@/effect/database"
import { relayWorkspacesEffect } from "@/effect/workspaces"
import { databaseTable } from "@/lib/database-config"
import type { OwningWorkspace } from "@/lib/workspaces"

interface InvitedRelayRow extends RowDataPacket {
  hostname: string
  id: string
  port: number
  use_tls: number
}

export interface InvitedRelay {
  hostname: string
  id: string
  port: number
  useTls: boolean
  /** The one that owns it, to know who they'd be joining. */
  workspace: OwningWorkspace | null
}

/**
 * Relays the user is invited to and hasn't answered, with what their Relays
 * table row shows. Every Relay grant includes `relay.read`, so the invitee
 * sees no more of the Relay than accepting would show them.
 */
export const listInvitedRelaysEffect = Effect.fn(
  "ResourceInvitations.invitedRelays"
)(function* (userId: string) {
  const database = yield* Database
  const now = yield* Clock.currentTimeMillis
  const rows = yield* database.queryRows<InvitedRelayRow>(
    "resource_invitations.invited_relays",
    `SELECT DISTINCT r.id, r.hostname, r.port, r.use_tls
       FROM ${databaseTable("invitation")} i
       JOIN ${databaseTable("access_grant")} g ON g.id = i.access_id
       JOIN ${databaseTable("relay")} r ON r.id = i.relay_id
      WHERE i.user_id = ? AND i.access_type = 'scoped'
        AND i.accepted_at IS NULL AND i.declined_at IS NULL
        AND i.revoked_at IS NULL AND i.cancelled_at IS NULL
        AND i.expires_at > ?
        AND g.state = 'pending' AND g.resource_type = 'relay'
        AND r.enabled = TRUE`,
    [userId, now]
  )
  if (!rows.length) return []
  const workspaces = yield* relayWorkspacesEffect()
  return rows.map((row): InvitedRelay => ({
    hostname: row.hostname,
    id: row.id,
    port: row.port,
    useTls: Boolean(row.use_tls),
    workspace: workspaces.get(row.id) ?? null,
  }))
})

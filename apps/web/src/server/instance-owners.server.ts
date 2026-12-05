import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { Database } from "@/effect/database"
import { attachRelayOwnersEffect } from "@/effect/relay-owners"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { resolveDisplayName } from "@/lib/display-name"

// Who owns each instance a directory lists, named as a Relay's owner is:
// their email, and names made from it, only for platform administrators.

export interface InstanceOwner {
  id: string
  name: string
}

interface OwnerRow extends RowDataPacket {
  id: string
  owner_id: string | null
  relay_id: string
}

const ownerTables = {
  app: { id: "app_id", table: "app" },
  database: { id: "database_id", table: "database" },
  server: { id: "instance_id", table: "instance" },
} as const

export const instanceOwnerKey = (relayId: string, id: string) =>
  `${relayId}:${id}`

/**
 * The owner of each of `instances` (already ones `user` may read), keyed by
 * `instanceOwnerKey`; one with no owner, or a gone one, is left out.
 */
export const instanceOwnersEffect = Effect.fn("instances.owners")(function* (
  user: AuthenticatedUser,
  kind: keyof typeof ownerTables,
  instances: ReadonlyArray<{ id: string; relayId: string }>
) {
  const owners = new Map<string, InstanceOwner>()
  if (instances.length === 0) return owners
  const { id, table } = ownerTables[kind]
  const database = yield* Database
  const rows = yield* database.queryRows<OwnerRow>(
    `instances.owners.${kind}`,
    `SELECT ${id} AS id, relay_id, owner_id FROM ${databaseTable(table)}
      WHERE owner_id IS NOT NULL`
  )
  const listed = new Set(
    instances.map((instance) => instanceOwnerKey(instance.relayId, instance.id))
  )
  const owned = rows
    .map((row) => ({
      createdBy: row.owner_id,
      key: instanceOwnerKey(row.relay_id, row.id),
    }))
    .filter((row) => listed.has(row.key))
  const named = yield* attachRelayOwnersEffect(owned, isPlatformAdmin(user))
  for (const row of named) {
    if (row.createdBy === user.id) {
      owners.set(row.key, {
        id: user.id,
        name: resolveDisplayName(user.name, user.email),
      })
    } else if (row.createdBy && row.ownerName) {
      owners.set(row.key, { id: row.createdBy, name: row.ownerName })
    }
  }
  return owners
})

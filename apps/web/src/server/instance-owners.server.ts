import type { ResourceKind } from "@workspace/contracts"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { Database } from "@/effect/database"
import { viewedOwnersEffect, type ViewedOwner } from "@/effect/relay-owners"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"

// Who owns each instance a directory lists, named as a Relay's owner is
// (`viewedOwnersEffect`), as a group's owner is too.

export type InstanceOwner = ViewedOwner

interface OwnerRow extends RowDataPacket {
  id: string
  owner_id: string | null
  relay_id: string
}

const ownerTables = {
  app: { id: "app_id", table: "app" },
  database: { id: "database_id", table: "database" },
  server: { id: "instance_id", table: "instance" },
} as const satisfies Record<ResourceKind, { id: string; table: string }>

export const instanceOwnerKey = (relayId: string, id: string) =>
  `${relayId}:${id}`

/**
 * The owner of each of `instances` (already ones `user` may read), keyed by
 * `instanceOwnerKey`; one with no owner, or a gone one, is left out.
 */
export const instanceOwnersEffect = Effect.fn("instances.owners")(function* (
  user: AuthenticatedUser,
  kind: ResourceKind,
  instances: ReadonlyArray<{ id: string; relayId: string }>
) {
  const owners = new Map<string, InstanceOwner>()
  if (instances.length === 0) return owners
  yield* Effect.annotateCurrentSpan({
    "instance.count": instances.length,
    "instance.kind": kind,
  })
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
  const named = yield* viewedOwnersEffect(user, owned)
  owned.forEach((row, index) => {
    const owner = named[index]
    if (owner) owners.set(row.key, owner)
  })
  return owners
})

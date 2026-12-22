import type { RowDataPacket } from "mysql2/promise"
import { Cache, Effect, Exit, Request, RequestResolver } from "effect"
import { documentRead } from "@/effect/document-reads"
import type { DatabaseError } from "@/effect/errors"

import { Database } from "@/effect/database"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { platformAdminIdsEffect } from "@/effect/notifications"
import { DISPLAY_NAME_MAX_LENGTH, resolveDisplayName } from "@/lib/display-name"

interface RelayOwnerRow extends RowDataPacket {
  email: string
  id: string
  name: string | null
}

export interface RelayOwnerFields {
  ownerEmail: string | null
  ownerName: string | null
}

class Owner extends Request.Class<
  { readonly id: string },
  RelayOwnerRow | undefined,
  DatabaseError
> {}

// Batch overlapping sets by owner ID. Keep the resolver and raw user rows
// private to this render. Display names and email visibility remain per viewer.
const ownerLookup = documentRead(
  Effect.gen(function* () {
    const database = yield* Database
    const resolver = RequestResolver.make<Owner>(
      Effect.fnUntraced(function* (entries) {
        const ids = entries.map((entry) => entry.request.id)
        const rows = yield* database.queryRows<RelayOwnerRow>(
          "relays.owners.list",
          `SELECT id, name, email FROM ${databaseTable("user")}
        WHERE id IN (${ids.map(() => "?").join(", ")})`,
          ids
        )
        const byId = new Map(rows.map((row) => [row.id, row]))
        for (const entry of entries)
          entry.completeUnsafe(Exit.succeed(byId.get(entry.request.id)))
      })
    )
    return yield* RequestResolver.asCache(resolver, {
      capacity: Infinity,
      timeToLive: (exit) => (Exit.isFailure(exit) ? 0 : Infinity),
    })
  })
)

const unnamedOwner = "Unnamed user"

/**
 * Attach each Relay creator's identity. Like Brick catalogs, owner emails are
 * only for platform administrators; others never see email-derived names.
 */
export const attachRelayOwnersEffect = Effect.fn("relays.owners.attach")(
  function* <TRelay extends { createdBy: string | null }>(
    relays: ReadonlyArray<TRelay>,
    includeOwnerDetails: boolean
  ) {
    const ownerIds = [
      ...new Set(
        relays.flatMap((relay) => (relay.createdBy ? [relay.createdBy] : []))
      ),
    ]
    const lookup = yield* ownerLookup
    const ownersById = new Map(
      yield* Effect.forEach(
        ownerIds,
        (id) =>
          Cache.get(lookup, new Owner({ id })).pipe(
            Effect.map((owner) => [id, owner] as const)
          ),
        { concurrency: "unbounded" }
      )
    )
    return relays.map((relay): TRelay & RelayOwnerFields => {
      const owner = relay.createdBy
        ? ownersById.get(relay.createdBy)
        : undefined
      return {
        ...relay,
        ownerEmail: owner && includeOwnerDetails ? owner.email : null,
        ownerName: owner ? ownerDisplayName(owner, includeOwnerDetails) : null,
      }
    })
  }
)

// Owners' email-derived names are only for those who may see their email.
export function ownerDisplayName(
  owner: Pick<RelayOwnerRow, "email" | "name">,
  includeOwnerDetails: boolean
): string {
  if (includeOwnerDetails) return resolveDisplayName(owner.name, owner.email)
  const name = owner.name?.trim()
  return name ? name.slice(0, DISPLAY_NAME_MAX_LENGTH) : unnamedOwner
}

/**
 * Tells whether a Relay is Kiln's own by its creator: a platform
 * administrator's, or nobody's, which only they manage.
 */
export const kilnOwnedEffect = Effect.fnUntraced(function* () {
  const admins = new Set(yield* platformAdminIdsEffect())
  return ({ createdBy }: { readonly createdBy: string | null }) =>
    createdBy === null || admins.has(createdBy)
})

/** Someone who owns something, as a viewer sees them. */
export interface ViewedOwner {
  id: string
  name: string
}

/**
 * Who owns each of `owned`, in order, as `viewer` may see them: named as a
 * Relay's owner is (`attachRelayOwnersEffect`), and the viewer themself
 * from their session. Null for nobody, or someone Hearth no longer knows.
 */
export const viewedOwnersEffect = Effect.fn("owners.viewed")(function* (
  viewer: AuthenticatedUser,
  owned: ReadonlyArray<{ createdBy: string | null }>
) {
  const others = owned.map((row) => ({
    createdBy: row.createdBy === viewer.id ? null : row.createdBy,
  }))
  const named = yield* attachRelayOwnersEffect(others, isPlatformAdmin(viewer))
  return owned.map((row, index): ViewedOwner | null => {
    if (row.createdBy === viewer.id) {
      return {
        id: viewer.id,
        name: resolveDisplayName(viewer.name, viewer.email),
      }
    }
    const name = named[index]?.ownerName
    return row.createdBy && name ? { id: row.createdBy, name } : null
  })
})

import { instanceCreatePermissions } from "@workspace/contracts"
import { Effect } from "effect"

import { isPlatformAdmin, listUserGrantsEffect } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { grantHasPermission } from "@/lib/permissions"
import { effectiveScopePermissions } from "@/lib/resource-permissions"
import { listPersistedRelaysEffect } from "@/lib/relay-registry"
import {
  resolveServerNavigation,
  type ServerNavigationInput,
} from "@/lib/server-navigation"
import { listInstanceDirectoryEffect } from "@/lib/instance-directory"
import {
  loadManagedDomainAddressesEffect,
  managedAddressForInstance,
} from "@/server/addresses.server"
import {
  instanceOwnerKey,
  instanceOwnersEffect,
} from "@/server/instance-owners.server"

const readableServers = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  ids?: readonly string[]
) {
  const { relays, grants, records, addresses } = yield* Effect.all(
    {
      relays: listPersistedRelaysEffect(),
      grants: isPlatformAdmin(user)
        ? Effect.succeed([])
        : listUserGrantsEffect(user.id),
      records: listInstanceDirectoryEffect(ids),
      addresses: loadManagedDomainAddressesEffect(),
    },
    { concurrency: 4 }
  )
  const relayNames = new Map(
    relays
      .filter((relay) => relay.enabled)
      .map((relay) => [relay.id, relay.name])
  )
  const readable = records.filter(
    (record) =>
      relayNames.has(record.relayId) &&
      (isPlatformAdmin(user) ||
        effectiveScopePermissions(grants, {
          relayId: record.relayId,
          resourceType: "instance",
          resourceId: record.id,
        }).has("instance.read"))
  )
  const describe = (record: (typeof readable)[number]) => {
    const { publicHost: _host, publicPort: _port, ...metadata } = record
    return {
      ...metadata,
      connectAddress: managedAddressForInstance(addresses, record),
      relayName: relayNames.get(record.relayId)!,
    }
  }
  return { readable, describe }
})

export const readInfraServerDirectory = Effect.fn("Infra.directory.servers")(
  function* (user: AuthenticatedUser, ids?: readonly string[]) {
    const { readable, describe } = yield* readableServers(user, ids)
    const owners = yield* instanceOwnersEffect(user, "server", readable)
    return readable.map((record) => ({
      ...describe(record),
      owner: owners.get(instanceOwnerKey(record.relayId, record.id)) ?? null,
    }))
  }
)

// Count the same permission-filtered, decodable records as the full list.
// Only the selected game server needs an address. Navigation never needs owners.
export const readServerNavigation = Effect.fn("Infra.navigation")(function* (
  user: AuthenticatedUser,
  input: ServerNavigationInput
) {
  const { readable, describe } = yield* readableServers(user)
  const { instance, serverCount } = resolveServerNavigation(readable, input)
  return { instance: instance ? describe(instance) : null, serverCount }
})

export const readInfraRelayOptions = Effect.fn("Infra.directory.relays")(
  function* (user: AuthenticatedUser, kind: "app" | "database") {
    const { relays, grants } = yield* Effect.all(
      {
        relays: listPersistedRelaysEffect(),
        grants: isPlatformAdmin(user)
          ? Effect.succeed([])
          : listUserGrantsEffect(user.id),
      },
      { concurrency: 2 }
    )
    return {
      relays: relays.flatMap((relay) => {
        if (!relay.enabled) return []
        const permissions = effectiveScopePermissions(grants, {
          relayId: relay.id,
          resourceType: "relay",
          resourceId: relay.id,
        })
        const canCreate =
          isPlatformAdmin(user) ||
          instanceCreatePermissions[kind].every((permission) =>
            permissions.has(permission)
          )
        const canRead =
          isPlatformAdmin(user) ||
          permissions.has(`${kind}.read`) ||
          (kind === "database" &&
            grants.some(
              (grant) =>
                grant.relayId === relay.id &&
                grant.resourceType === "database" &&
                grantHasPermission(grant, "database.read")
            ))
        return canRead || canCreate
          ? [{ id: relay.id, name: relay.name, canCreate }]
          : []
      }),
    }
  }
)

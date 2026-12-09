import { instanceKind, relayCapacitySchema } from "@workspace/contracts"

import { runAppEffect } from "@/effect/runtime"
import {
  canReadRelayNode,
  isPlatformAdmin,
  listUserGrants,
} from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { getAppDirectoryHandler } from "@/server/app-access"
import { readInfraServerDirectory } from "@/server/infra-directory.server"
import {
  databaseRpc,
  readManagedDatabaseDirectory,
  requiredRelay,
} from "@/server/managed-database-access"

/**
 * What a Relay's node can still assign to limits, and what holds the rest,
 * as the Relay counts it when it checks a limit: one request to it. Only
 * people who may read the node get it, as its limits dialogs show it. Each
 * instance is named only for a person who may read it; one they may not
 * still counts, without its ID or name.
 */
export async function relayCapacityFor(
  user: AuthenticatedUser,
  relayId: string
) {
  const relay = await requiredRelay(relayId)
  const grants = isPlatformAdmin(user)
    ? []
    : await listUserGrants(user.id, relay.id)
  if (!canReadRelayNode(user, relay.id, grants)) return null
  const [capacity, servers, apps, databases] = await Promise.all([
    databaseRpc(relay, "relay.capacity.read", {}, 30_000).then((value) =>
      relayCapacitySchema.parse(value)
    ),
    runAppEffect("relays.capacity.servers", readInfraServerDirectory(user)),
    getAppDirectoryHandler(user),
    readManagedDatabaseDirectory(user),
  ])
  const names = new Map(
    [
      ...servers.map((row) => ["server", row] as const),
      ...apps.map((row) => ["app", row] as const),
      ...databases.map((row) => ["database", row] as const),
    ].flatMap(([kind, row]) =>
      row.relayId === relayId ? [[`${kind}:${row.id}`, row.name] as const] : []
    )
  )
  return {
    ...capacity,
    instances: capacity.instances.map((instance) => {
      const kind = instanceKind(instance.kind)
      const name = names.get(`${kind}:${instance.id}`)
      return {
        kind,
        id: name === undefined ? null : instance.id,
        name: name ?? null,
        running: instance.running,
        limits: instance.limits,
        pendingLimits: instance.pendingLimits,
      }
    }),
  }
}

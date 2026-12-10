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
 * people who may read the node get it, as its limits dialogs show it. Only
 * the instances a person may read are listed; the rest still count in the
 * totals, and nothing else of them is shown.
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
    instances: capacity.instances.flatMap((instance) => {
      const kind = instanceKind(instance.kind)
      const name = names.get(`${kind}:${instance.id}`)
      return name === undefined
        ? []
        : [
            {
              kind,
              id: instance.id,
              name,
              running: instance.running,
              limits: instance.limits,
              pendingLimits: instance.pendingLimits,
            },
          ]
    }),
  }
}

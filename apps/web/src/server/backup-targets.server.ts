import { databaseEngineSupportsLogicalBackups } from "@workspace/contracts"
import { Effect } from "effect"

import { promiseEffect } from "@/effect/promise"
import { isPlatformAdmin, listUserGrantsEffect } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { grantsAllowBackup } from "@/lib/backup-target-permissions"
import { listPersistedRelaysEffect } from "@/lib/relay-registry"
import { readInfraServerDirectory } from "@/server/infra-directory.server"
import { readManagedDatabaseDirectory } from "@/server/managed-database-access"

/**
 * What a person may back up, as one backup names it: game servers and
 * databases they may back up, a database only where its engine dumps
 * logically, and for a platform administrator each enabled Relay's Kiln
 * platform. Volumes and Apps aren't listed: naming them takes each
 * Relay's volumes, which their own lists read.
 */
export const readBackupTargets = Effect.fn("Backups.targets")(function* (
  user: AuthenticatedUser
) {
  const admin = isPlatformAdmin(user)
  const [servers, databases, relays, grants] = yield* Effect.all(
    [
      readInfraServerDirectory(user),
      promiseEffect(() => readManagedDatabaseDirectory(user)),
      listPersistedRelaysEffect(),
      admin ? Effect.succeed([]) : listUserGrantsEffect(user.id),
    ],
    { concurrency: "unbounded" }
  )
  const mayBackUp = (target: {
    id: string
    kind: "instance" | "database"
    relayId: string
  }) => admin || grantsAllowBackup(grants, target, "backup.create")
  return [
    ...servers.flatMap((server) =>
      mayBackUp({ id: server.id, kind: "instance", relayId: server.relayId })
        ? [
            {
              kind: "server" as const,
              id: server.id,
              name: server.name,
              relayId: server.relayId,
              relayName: server.relayName,
            },
          ]
        : []
    ),
    ...databases.flatMap((database) =>
      databaseEngineSupportsLogicalBackups(database.engine) &&
      mayBackUp({
        id: database.id,
        kind: "database",
        relayId: database.relayId,
      })
        ? [
            {
              kind: "database" as const,
              id: database.id,
              name: database.name,
              relayId: database.relayId,
              relayName: database.relayName,
            },
          ]
        : []
    ),
    ...(admin
      ? relays.flatMap((relay) =>
          relay.enabled
            ? [
                {
                  kind: "platform" as const,
                  id: relay.id,
                  name: "Kiln platform",
                  relayId: relay.id,
                  relayName: relay.name,
                },
              ]
            : []
        )
      : []),
  ]
})

import type { ResourceType } from "@workspace/contracts"
import { Effect } from "effect"

import {
  DomainConfigurationError,
  type HostnameInUseError,
} from "@/effect/errors"
import { listAppRecordsEffect } from "@/effect/managed-apps"
import { isPlatformAdmin, listUserGrants } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { listInstanceDirectoryEffect } from "@/lib/instance-directory"
import { effectiveScopePermissions } from "@/lib/resource-permissions"
import { hasAppPermission } from "@/server/app-access"

/** What a person can do on the game servers, apps and databases they reach. */
export async function resourceAccess(user: AuthenticatedUser) {
  if (isPlatformAdmin(user)) {
    return {
      app: (_relayId: string, _appId: string, _manage: boolean) => true,
      instance: (_relayId: string, _instanceId: string, _write: boolean) =>
        true,
      hostname: (_owner: HostnameOwnerScope, _write: boolean) => true,
    }
  }
  const grants = await listUserGrants(user.id)
  const access = {
    app: (relayId: string, appId: string, manage: boolean) =>
      hasAppPermission(
        user,
        grants,
        { appId, relayId },
        // Changing web routes takes the same of every kind.
        manage ? "instance.network.write" : "app.read"
      ),
    instance: (relayId: string, instanceId: string, write: boolean) =>
      effectiveScopePermissions(grants, {
        relayId,
        resourceId: instanceId,
        resourceType: "instance",
      }).has(write ? "instance.network.write" : "instance.network.read"),
    // A database's one name is its public address, changed by opening it.
    database: (relayId: string, databaseId: string, write: boolean) =>
      effectiveScopePermissions(grants, {
        relayId,
        resourceId: databaseId,
        resourceType: "database",
      }).has(
        write ? "database.network.public-port.write" : "database.network.read"
      ),
  }
  return {
    app: access.app,
    instance: access.instance,
    /** Whether they can see, or change, a hostname its owner's kind gives. */
    hostname: (owner: HostnameOwnerScope, write: boolean) =>
      access[owner.resourceType](owner.relayId, owner.resourceId, write),
  }
}

interface HostnameOwnerScope {
  readonly relayId: string
  readonly resourceId: string
  readonly resourceType: ResourceType
}

/**
 * Says which game server or app holds a taken hostname, when the person can
 * see it; otherwise only that it's taken.
 */
export const explainHostnameInUseEffect = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  error: HostnameInUseError
) {
  const name = yield* holderNameEffect(user, error.holder)
  return yield* DomainConfigurationError.make({
    message: name
      ? `${error.hostname} is already in use by ${name}`
      : error.message,
  })
})

const holderNameEffect = Effect.fnUntraced(function* (
  user: AuthenticatedUser,
  holder: HostnameInUseError["holder"]
) {
  if (!holder) return null
  const access = yield* Effect.promise(() => resourceAccess(user))
  if (holder.resourceType === "app") {
    if (!access.app(holder.relayId, holder.resourceId, false)) return null
    const apps = yield* listAppRecordsEffect()
    return (
      apps.find(
        (app) =>
          app.appId === holder.resourceId && app.relayId === holder.relayId
      )?.name ?? null
    )
  }
  if (!access.hostname(holder, false)) return null
  const directory = yield* listInstanceDirectoryEffect()
  return (
    directory.find(
      (record) =>
        record.id === holder.resourceId && record.relayId === holder.relayId
    )?.name ?? null
  )
})

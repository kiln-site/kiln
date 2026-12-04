import type { RowDataPacket } from "mysql2/promise"
import {
  APP_ENVIRONMENT_NAME_PATTERN,
  appConfigSchema,
  appEnvironmentHolds,
  appEnvironmentReserved,
  appMountsSchema,
  changeAppEnvironment,
  permissionRelayReach,
} from "@workspace/contracts"
import type {
  AppConfig,
  AppEnvironmentChange,
  AppMount,
} from "@workspace/contracts"
import { Effect } from "effect"
import type { z } from "zod"

import {
  listAppRecordsEffect,
  loadAppConfigEffect,
  updateAppConfigEffect,
  type AppBrickRecord,
  type AppKilnFile,
} from "@/effect/managed-apps"
import { InvalidRequestError } from "@/effect/errors"
import { ownerDisplayName } from "@/effect/relay-owners"
import { loadPrimaryTunnelNamesEffect } from "@/effect/primary-addresses"
import { runAppEffect } from "@/effect/runtime"
import {
  isPlatformAdmin,
  listUserGrants,
  requireRelayPermission,
} from "@/lib/access-control"
import type { AccessGrant } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { databasePool } from "@/lib/database"
import { transferResourceOwnershipEffect } from "@/lib/platform-access"
import { accessPermissions, grantHasPermission } from "@/lib/permissions"
import type { AccessPermission } from "@/lib/permissions"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  changedAppPorts,
  type AppPortChange,
  type AppPortsChanged,
} from "@/server/app-ports.server"
import { requireEligibleResourceUser } from "@/server/auth"
import { requiredRelay } from "@/server/managed-database-access"
import { resourceOperation } from "@/server/resource-operation.server"

// Server-only helpers for app requests, kept apart from the server functions
// in apps.ts so their server imports stay out of the client bundle. App
// permissions are granted on a Relay, for every app on it.

export async function authorizedApp(
  data: { appId: string; relayId: string },
  permission: AccessPermission
) {
  return authorizedAppFor(await requireEligibleResourceUser(), data, permission)
}

export async function authorizedAppFor(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string },
  permission: AccessPermission
) {
  const relay = await requiredRelay(data.relayId)
  await requireRelayPermission({
    appId: data.appId,
    permission,
    relayId: data.relayId,
    user,
  })
  const app = await runAppEffect(
    "apps.config.internal",
    loadAppConfigEffect(data.relayId, data.appId)
  )
  if (!app) throw new Error("App not found")
  return { app, relay, user }
}

// What an edit may change. Limits change through their own update, which
// applies them to running containers, and databases through the network,
// which the Relay keeps; everything else waits for the next deployment.
// Mounts have no default, so an edit that leaves them out keeps them. A
// host port is published once for each protocol: a second couldn't deploy.
export const appConfigPatchSchema = appConfigSchema
  .omit({ serviceLimits: true })
  .partial()
  .extend({
    mounts: appMountsSchema.optional(),
    ports: appConfigSchema.shape.ports
      .superRefine((ports, context) => {
        const seen = new Set<string>()
        for (const { hostPort, protocol } of ports) {
          const key = `${hostPort}/${protocol}`
          if (seen.has(key)) {
            context.addIssue({
              code: "custom",
              message: `${key} is published more than once`,
            })
          }
          seen.add(key)
        }
      })
      .optional(),
  })

// The app's configuration. Its environment and the files it mounts carry
// secrets, so only people who can change the app see them.
export async function getAppConfigHandler(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string }
): Promise<{
  /** The Brick it follows, for an App that follows one. */
  brick:
    | (Pick<AppBrickRecord, "member" | "name" | "revision"> & {
        /** Whether it carries the file the App runs, which is the Brick's. */
        written: boolean
      })
    | null
  config: AppConfig
  environmentHidden: boolean
  /**
   * The Kiln file it follows, and which of its settings the file set, for
   * an App that follows one: those are changed in its repository.
   */
  kilnFile: AppKilnFile | null
}> {
  const { app } = await authorizedAppFor(user, data, "app.read")
  const canManage = await Effect.runPromise(
    Effect.tryPromise({
      try: () =>
        requireRelayPermission({
          appId: data.appId,
          permission: "app.manage",
          relayId: data.relayId,
          user,
        }),
      catch: (cause) => cause,
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  )
  return {
    // Not its answers, which can be secrets, nor where it came from.
    brick: app.brick
      ? {
          member: app.brick.member,
          name: app.brick.name,
          revision: app.brick.revision,
          written: app.brick.written ?? false,
        }
      : null,
    config: canManage
      ? app.config
      : {
          ...app.config,
          environment: "",
          mounts: app.config.mounts.map((mount) =>
            mount.source.type === "file"
              ? { ...mount, source: { ...mount.source, content: "" } }
              : mount
          ),
        },
    environmentHidden: !canManage,
    // The names of the variables it set are part of the environment, which
    // only those who manage the App read.
    kilnFile: app.kilnFile
      ? {
          ...app.kilnFile,
          environment: canManage ? app.kilnFile.environment : [],
        }
      : null,
  }
}

/**
 * Variables of its environment to set and remove, each by its name, rather
 * than its whole text as the page's editor saves it.
 */
export interface AppVariablesChange {
  set: ReadonlyArray<{ name: string; value: string }>
  unset: ReadonlyArray<string>
}

/** What a change by name did to each variable it names. Names only. */
export type AppVariablesChanged = Omit<AppEnvironmentChange, "environment">

/**
 * The environment saved now with the variables changed, every other line
 * kept as it was written, and what changed. A refusal names a variable and
 * never its value.
 */
export function changedAppEnvironment(
  environment: string,
  change: AppVariablesChange
): AppEnvironmentChange {
  const named = [...change.set.map(({ name }) => name), ...change.unset]
  // Not said back: text that isn't a name may be a value given as one.
  if (
    named.some(
      (name) => !APP_ENVIRONMENT_NAME_PATTERN.test(name) || name.length > 256
    )
  ) {
    throw new InvalidRequestError({
      message:
        "A variable's name is letters, digits and underscores, not starting with a digit",
    })
  }
  // A name the Relay keeps for itself would be said set, and set nothing.
  const reserved = change.set.find(({ name }) => appEnvironmentReserved(name))
  if (reserved) {
    throw new InvalidRequestError({
      message: `${reserved.name} is a name the Relay keeps for itself, and sets for no App`,
    })
  }
  const unheld = change.set.find(({ value }) => !appEnvironmentHolds(value))
  if (unheld) {
    throw new InvalidRequestError({
      message: `The value of ${unheld.name} has a line break or a NUL, which an environment can't hold`,
    })
  }
  const changed = changeAppEnvironment(environment, {
    set: new Map(change.set.map(({ name, value }) => [name, value])),
    unset: change.unset,
  })
  if (
    !appConfigSchema.shape.environment.safeParse(changed.environment).success
  ) {
    throw new InvalidRequestError({
      message: "The environment would be longer than an App's can be",
    })
  }
  return changed
}

/**
 * Saves only the fields an edit changes, into the config saved now. A path
 * on the node reaches anything on it, so mounting a new one takes the
 * permission that edits the host's files. Variables named in `variables`
 * are changed in the environment saved then, and the one port `ports`
 * names in the ports saved then, so one someone else saved meanwhile is
 * kept.
 */
export async function updateAppConfigHandler(
  user: AuthenticatedUser,
  data: {
    appId: string
    config: unknown
    ports?: AppPortChange
    relayId: string
    variables?: AppVariablesChange
  },
  /** How its Relay is told who asked, as their operation has it. */
  subject?: string
): Promise<{
  /** False when a change by name found everything as asked, and saved nothing. */
  changed: boolean
  config: AppConfig
  /** What changing one port did; null when none was named. */
  ports: AppPortsChanged | null
  /** What changing `variables` did, by name; null when none were named. */
  variables: AppVariablesChanged | null
}> {
  const patch = appConfigPatchSchema.parse(data.config)
  const { ports, variables } = data
  if (variables && patch.environment !== undefined) {
    throw new InvalidRequestError({
      message: "Change the environment's text or its variables, not both",
    })
  }
  if (ports && patch.ports !== undefined) {
    throw new InvalidRequestError({
      message: "Change its list of ports or one port, not both",
    })
  }
  const { app } = await authorizedAppFor(user, data, "app.manage")
  if (patch.mounts && mountsNewHostPath(app.config, patch.mounts)) {
    await requireRelayPermission({
      permission: "relay.files.write",
      relayId: data.relayId,
      user,
    })
  }
  // Read while its lane is held: a change by name that changes nothing
  // saves nothing, and tells its Relay nothing.
  const what = (change: AppEnvironmentChange) => {
    const { environment: _text, ...named } = change
    return named
  }
  if (Object.keys(patch).length === 0 && (variables || ports)) {
    const change = variables
      ? changedAppEnvironment(app.config.environment, variables)
      : null
    const port = ports ? changedAppPorts(app.config.ports, ports) : null
    if (
      (!change || (change.set.length === 0 && change.removed.length === 0)) &&
      (!port || !port.changed)
    ) {
      return {
        changed: false,
        config: app.config,
        ports: port,
        variables: change && what(change),
      }
    }
  }
  // As the save found it, holding the App's row.
  const saved: {
    change: AppEnvironmentChange | null
    ports: AppPortsChanged | null
  } = { change: null, ports: null }
  const config = await runAppEffect(
    "apps.config.save",
    updateAppConfigEffect(
      data.relayId,
      data.appId,
      (current) => {
        const change = variables
          ? changedAppEnvironment(current.environment, variables)
          : null
        saved.change = change
        saved.ports = ports ? changedAppPorts(current.ports, ports) : null
        return appConfigSchema.parse({
          ...current,
          ...patch,
          ...(change ? { environment: change.environment } : {}),
          ...(saved.ports ? { ports: saved.ports.ports } : {}),
        })
      },
      subject
    )
  )
  return {
    changed: true,
    config,
    ports: saved.ports,
    variables: saved.change && what(saved.change),
  }
}

// Whether mounts mount a path on the node the saved config doesn't, in the
// same place and as read-only.
function mountsNewHostPath(
  saved: AppConfig,
  mounts: ReadonlyArray<AppMount>
): boolean {
  const key = (mount: AppMount) =>
    mount.source.type === "host"
      ? JSON.stringify([
          mount.service,
          mount.target,
          mount.source.path,
          mount.readOnly,
        ])
      : null
  const existing = new Set(saved.mounts.map(key))
  return mounts.some((mount) => {
    const mounted = key(mount)
    return mounted !== null && !existing.has(mounted)
  })
}

/**
 * Whether grants allow a permission on one app, or on every app on a Relay
 * when `appId` is left out. A Relay grant covers its apps; owning an app
 * covers that app.
 */
export function hasAppPermission(
  user: AuthenticatedUser,
  grants: ReadonlyArray<AccessGrant>,
  app: { appId?: string; relayId: string },
  permission: AccessPermission
): boolean {
  if (isPlatformAdmin(user)) return true
  return grants.some(
    (grant) =>
      grant.relayId === app.relayId &&
      (grant.resourceType === "relay" ||
        (grant.resourceType === "app" && grant.resourceId === app.appId)) &&
      grantHasPermission(grant, permission)
  )
}

// What an App's pages check: what Apps alone have, and what every instance
// has that reaches an App.
const appPermissions = accessPermissions.filter(
  (permission) =>
    permission.startsWith("app.") ||
    permissionRelayReach(permission).includes("app")
)

/** The Apps a person can see, each with what they may do to it. */
export async function getAppDirectoryHandler(user: AuthenticatedUser) {
  const [persistedRelays, grants, records, tunnelNames] = await Promise.all([
    listPersistedRelays(),
    isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
    runAppEffect("apps.directory", listAppRecordsEffect()),
    runAppEffect(
      "primaryAddresses.tunnelNames",
      loadPrimaryTunnelNamesEffect("app")
    ),
  ])
  const primaryTunnelNames = new Map(
    tunnelNames.map(({ instanceId, name }) => [instanceId, name])
  )
  const relayNames = new Map(
    persistedRelays
      .filter((relay) => relay.enabled)
      .map((relay) => [relay.id, relay.name])
  )
  return records.flatMap((record) => {
    const relayName = relayNames.get(record.relayId)
    if (!relayName || !hasAppPermission(user, grants, record, "app.read")) {
      return []
    }
    return [
      {
        id: record.appId,
        createdAt: record.createdAt,
        permissions: appPermissions.filter((permission) =>
          hasAppPermission(user, grants, record, permission)
        ),
        name: record.name,
        // Its name in a tailnet, when that is its primary address.
        primaryTunnelName: primaryTunnelNames.get(record.appId) ?? null,
        relayId: record.relayId,
        relayName,
      },
    ]
  })
}

interface AppOwnerRow extends RowDataPacket {
  email: string
  id: string
  name: string | null
}

// Who created an app, for those who can read the Relay's apps. As on the
// Access page, only those who can read the Relay's people see their email.
async function readableAppOwner(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string }
): Promise<{ canReadPeople: boolean; row: AppOwnerRow | undefined }> {
  const grants = isPlatformAdmin(user)
    ? []
    : await listUserGrants(user.id, data.relayId)
  if (!hasAppPermission(user, grants, data, "app.read")) {
    throw new Error("App not found")
  }
  const [apps] = await databasePool.query<
    Array<RowDataPacket & { owner_id: string | null }>
  >(
    `SELECT owner_id FROM ${databaseTable("app")} WHERE relay_id = ? AND app_id = ?`,
    [data.relayId, data.appId]
  )
  const app = apps[0]
  if (!app) throw new Error("App not found")
  const [rows] = await databasePool.query<Array<AppOwnerRow>>(
    `SELECT id, name, email FROM ${databaseTable("user")} WHERE id = ?`,
    [app.owner_id]
  )
  return {
    canReadPeople: hasAppPermission(user, grants, data, "access.read"),
    row: rows[0],
  }
}

// The app's owner as its Info rail shows them, or null when their account is
// gone, and whether the viewer may hand the app to someone else.
export async function getAppOwnerHandler(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string }
): Promise<{
  canTransfer: boolean
  owner: { email: string | null; name: string; userId: string } | null
}> {
  const { canReadPeople, row } = await readableAppOwner(user, data)
  return {
    canTransfer: isPlatformAdmin(user) || row?.id === user.id,
    owner: row
      ? {
          email: canReadPeople ? row.email : null,
          name: ownerDisplayName(row, canReadPeople),
          // For their picture.
          userId: row.id,
        }
      : null,
  }
}

/**
 * Makes the account with `email` the app's owner. The transfer admits only
 * an administrator or the app's owner, and a new owner with Relay access.
 * Asking by email keeps the Relay's people out of the owner's view.
 */
/** Refuses all but an App's owner or an administrator its transfer. */
export async function requireAppTransferable(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string }
): Promise<void> {
  const [apps] = await databasePool.query<
    Array<RowDataPacket & { owner_id: string | null }>
  >(
    `SELECT owner_id FROM ${databaseTable("app")} WHERE relay_id = ? AND app_id = ?`,
    [data.relayId, data.appId]
  )
  if (!apps[0]) throw new Error("App not found")
  if (!isPlatformAdmin(user) && apps[0].owner_id !== user.id)
    throw new Error("Only the app owner can transfer ownership")
}

export async function transferAppOwnershipHandler(
  user: AuthenticatedUser,
  data: { appId: string; email: string; relayId: string }
): Promise<{ previousOwnerId: string | null; userId: string }> {
  // Only the owner or an administrator learns anything about the email; the
  // transfer checks this again while it holds the app.
  await requireAppTransferable(user, data)
  const [rows] = await databasePool.query<
    Array<RowDataPacket & { id: string }>
  >(`SELECT id FROM ${databaseTable("user")} WHERE email = ? LIMIT 1`, [
    data.email,
  ])
  // One answer for a missing, ineligible or Relay-less account, so this
  // doesn't tell an app's owner who has an account here.
  const noRecipient = "No account with access to this Relay uses that email"
  const recipient = rows[0]
  if (!recipient) throw new Error(noRecipient)
  const result = await runAppEffect(
    "access.app.transferOwnership",
    transferResourceOwnershipEffect(user, {
      relayId: data.relayId,
      resourceType: "app",
      resourceId: data.appId,
      userId: recipient.id,
    }).pipe(
      Effect.mapError((error) =>
        /access to the Relay|enabled, verified account/u.test(error.message)
          ? new Error(noRecipient)
          : error
      )
    )
  )
  return { previousOwnerId: result.previousOwnerId, userId: recipient.id }
}

export function publishAppChange(
  relayId: string,
  directoryChanged: boolean
): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { relayId },
    topics: directoryChanged ? ["apps", "app-directory"] : ["apps"],
    type: "hearth.invalidate",
  })
}

// A host mount it adds also needs relay.files.write, which the run checks.
export const changeAppConfig = resourceOperation({
  kind: "app",
  id: (input: {
    appId: string
    config: z.infer<typeof appConfigPatchSchema>
    relayId: string
    variables?: AppVariablesChange
  }) => input.appId,
  name: "app.config.update",
  lock: { part: "config" },
  doing: "Changing this App's configuration",
  permission: () => "app.manage",
  run: async (user, data, subject) => {
    const { changed, config, variables } = await updateAppConfigHandler(
      user,
      data,
      subject
    )
    publishAppChange(data.relayId, false)
    // Which volumes the app uses shows on the Relay's Volumes page.
    if (data.config.mounts) {
      publishRealtimeChange({
        audience: { kind: "relays", relayIds: [data.relayId] },
        scope: { relayId: data.relayId },
        topics: ["relay-volumes"],
        type: "hearth.invalidate",
      })
    }
    return { changed, config, variables }
  },
  // Variables named as they already stand save nothing, and change nothing.
  changed: ({ changed }) => changed,
})

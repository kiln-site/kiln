import type { EnvironmentEdits } from "@/lib/shared-values"
import {
  requireOwnerAccess,
  requireSource,
  valueCatalog,
} from "@/server/value-catalog.server"
import { isDeepStrictEqual } from "node:util"
import type { RowDataPacket } from "mysql2/promise"
import {
  APP_ENVIRONMENT_NAME_PATTERN,
  appConfigSchema,
  appEnvironmentHolds,
  appEnvironmentVariables,
  appEnvironmentReserved,
  appServiceNameSchema,
  changeAppEnvironment,
  healthCheckSchema,
  permissionRelayReach,
  sameHealthCheck,
} from "@workspace/contracts"
import type {
  AppConfig,
  AppEnvironmentChange,
  BrickInputValue,
} from "@workspace/contracts"
import { Effect } from "effect"
import { z } from "zod"

import {
  listAppBrickNamesEffect,
  listAppRecordsEffect,
  loadAppConfigEffect,
  updateAppConfigEffect,
  type AppBrickRecord,
  type AppKilnFile,
} from "@/effect/managed-apps"
import { InvalidRequestError, ResourceNotFoundError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import { ownerDisplayName } from "@/effect/relay-owners"
import { loadPrimaryTunnelNamesEffect } from "@/effect/primary-addresses"
import {
  changesAppRegistryLoginsEffect,
  registryLoginKey,
} from "@/effect/registry-logins"
import { runAppEffect } from "@/effect/runtime"
import {
  isPlatformAdmin,
  listUserGrants,
  requireRelayPermission,
  requireRelayPermissionEffect,
} from "@/lib/access-control"
import type { ConfigurationSummary } from "@/lib/activity"
import type { AccessGrant } from "@/lib/access-control"
import type { AppMountChange } from "@/lib/app-mount-changes"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { databasePool } from "@/lib/database"
import { transferResourceOwnershipEffect } from "@/lib/platform-access"
import { accessPermissions, grantHasPermission } from "@/lib/permissions"
import { brickLogListener } from "@/lib/log-drain"
import type { AccessPermission } from "@/lib/permissions"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { listPersistedRelays } from "@/lib/relay-registry"
import {
  changedAppPorts,
  type AppPortChange,
  type AppPortsChanged,
} from "@/server/app-ports.server"
import { makeKilnVolumes } from "@/server/app-brick-volumes.server"
import {
  requireAppsPermission,
  volumeUsersOf,
} from "@/server/backup-target-access.server"
import {
  changedAppMounts,
  changedMountVolumeIds,
  mountsNewHostPath,
  newlyMountedVolumes,
  newMountVolumes,
  type AppMountsChanged,
} from "@/server/app-mounts.server"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  instanceOwnerKey,
  instanceOwnersEffect,
} from "@/server/instance-owners.server"
import { requiredRelay } from "@/server/managed-database-access"
import { resourceOperation } from "@/server/resource-operation.server"
import {
  exclusive,
  lockAs,
  relayKey,
  resourceKey,
  shared,
} from "@/operations/lanes"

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
// applies them to running containers, databases through the network,
// which the Relay keeps, and mounts one at a time (`AppMountChange`);
// everything else waits for the next deployment. A host port is published
// once for each protocol: a second couldn't deploy. A field with a default is
// left out or named anew: `partial` keeps the default, which would empty it in
// every edit of something else. A service's health check changes on its own, and
// null goes back to what its file or image says.
export const appConfigPatchSchema = appConfigSchema
  .omit({ mounts: true, serviceHealthchecks: true, serviceLimits: true })
  .partial()
  .extend({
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
    serviceHealthchecks: z
      .record(appServiceNameSchema, healthCheckSchema.nullable())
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
        /** Whether it's one of Kiln's that logs can be sent to. */
        takesLogs: boolean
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
          takesLogs: brickLogListener(app.brick.source) !== null,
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

// Compare the actual saved values, but retain only the names of known
// sections and how many environment variables changed.
function configSummary(
  before: AppConfig,
  after: AppConfig
): ConfigurationSummary {
  const fields: ConfigurationSummary["fields"] = []
  for (const key of [
    "command",
    "compose",
    "dockerfile",
    "image",
    "sourceType",
  ] as const) {
    if (before[key] !== after[key]) fields.push(key)
  }
  if (
    !sameHealthCheck(before.healthcheck, after.healthcheck) ||
    !isDeepStrictEqual(before.serviceHealthchecks, after.serviceHealthchecks)
  )
    fields.push("healthcheck")
  if (!isDeepStrictEqual(before.ports, after.ports)) fields.push("ports")
  if (!isDeepStrictEqual(before.mounts, after.mounts)) fields.push("mounts")
  let variables = 0
  if (before.environment !== after.environment) {
    const old = appEnvironmentVariables(before.environment),
      next = appEnvironmentVariables(after.environment)
    for (const name of new Set([...old.keys(), ...next.keys()]))
      if (old.get(name) !== next.get(name)) variables++
    if (!variables) fields.push("environment")
  }
  return { fields, variables }
}

/**
 * Saves only the fields an edit changes, into the config saved now.
 * Variables named in `variables` are changed in the environment saved
 * then, the one port `ports` names in the ports saved then, and the mounts
 * `mounts` changes in the mounts saved then, so one someone else saved
 * meanwhile is kept. A path on the node reaches anything on it, so
 * mounting a new one takes the permission that edits the host's files,
 * and a new volume the one that makes volumes on the Relay.
 */
export async function updateAppConfigHandler(
  user: AuthenticatedUser,
  data: {
    appId: string
    config: unknown
    mounts?: ReadonlyArray<AppMountChange>
    ports?: AppPortChange
    relayId: string
    variables?: AppVariablesChange
    environmentEdits?: EnvironmentEdits | undefined
    /** The registry logins it's to use, saved with the rest or not at all. */
    registryLogins?: ReadonlyArray<string> | undefined
  },
  /** How its Relay is told who asked, as their operation has it. */
  subject?: string
): Promise<{
  summary: ConfigurationSummary
  /** False when a change by name found everything as asked, and saved nothing. */
  changed: boolean
  config: AppConfig
  /** What changing one port did; null when none was named. */
  ports: AppPortsChanged | null
  /** What changing `variables` did, by name; null when none were named. */
  variables: AppVariablesChanged | null
}> {
  const { serviceHealthchecks, ...patch } = appConfigPatchSchema.parse(
    data.config
  )
  const { ports, variables, environmentEdits } = data
  if (environmentEdits && patch.environment === undefined)
    throw new InvalidRequestError({
      message: "Include the environment when editing its sources.",
    })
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
  const { app, relay } = await authorizedAppFor(user, data, "app.manage")
  const { mounts } = data
  if (mounts && newMountVolumes(data.appId, mounts).length > 0) {
    await requireRelayPermission({
      appId: data.appId,
      permission: "relay.configure",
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
  const { registryLogins } = data
  const loginsChanged =
    registryLogins !== undefined &&
    (await runAppEffect(
      "apps.registryLogins.changes",
      changesAppRegistryLoginsEffect(data.relayId, data.appId, registryLogins)
    ))
  if (
    Object.keys(patch).length === 0 &&
    !serviceHealthchecks &&
    !loginsChanged &&
    (variables || ports || mounts || registryLogins)
  ) {
    const change = variables
      ? changedAppEnvironment(app.config.environment, variables)
      : null
    const port = ports ? changedAppPorts(app.config.ports, ports) : null
    const mounted = mounts
      ? changedAppMounts(data.appId, app.config.mounts, mounts)
      : null
    if (
      (!change || (change.set.length === 0 && change.removed.length === 0)) &&
      (!port || !port.changed) &&
      (!mounted || !mounted.changed)
    ) {
      return {
        changed: false,
        summary: { fields: [], variables: 0 },
        config: app.config,
        ports: port,
        variables: change && what(change),
      }
    }
  }
  // As the save found it, holding the App's row.
  const saved: {
    before: AppConfig
    change: AppEnvironmentChange | null
    mounts: AppMountsChanged | null
    ports: AppPortsChanged | null
  } = { before: app.config, change: null, mounts: null, ports: null }
  if (environmentEdits?.approve.length) {
    await runAppEffect(
      "apps.config.approve",
      Effect.gen(function* () {
        const catalog = yield* valueCatalog(user)
        for (const grant of environmentEdits.approve) {
          const source = yield* requireSource(
            catalog,
            grant.source,
            data.relayId,
            data.appId
          )
          if (
            source.scope?.kind === "app" ||
            source.id === data.appId ||
            !!grant.alias !== !!source.alias ||
            (!grant.alias && !source.scope)
          )
            return yield* new InvalidRequestError({
              message: "Choose a variable or another instance.",
            })
        }
        yield* requireOwnerAccess(
          catalog,
          data.relayId,
          data.appId,
          environmentEdits.approve.map((grant) => grant.source)
        )
      })
    )
  }
  const config = await runAppEffect(
    "apps.config.save",
    updateAppConfigEffect(
      data.relayId,
      data.appId,
      (current) => {
        const change = variables
          ? changedAppEnvironment(current.environment, variables)
          : null
        saved.before = current
        saved.change = change
        saved.ports = ports ? changedAppPorts(current.ports, ports) : null
        saved.mounts = mounts
          ? changedAppMounts(data.appId, current.mounts, mounts)
          : null
        return appConfigSchema.parse({
          ...current,
          ...patch,
          ...(serviceHealthchecks
            ? {
                serviceHealthchecks: Object.fromEntries(
                  Object.entries({
                    ...current.serviceHealthchecks,
                    ...serviceHealthchecks,
                  }).filter(([, check]) => check !== null)
                ),
              }
            : {}),
          ...(change ? { environment: change.environment } : {}),
          ...(saved.ports ? { ports: saved.ports.ports } : {}),
          ...(saved.mounts ? { mounts: saved.mounts.mounts } : {}),
        })
      },
      subject,
      (before, next) =>
        Effect.gen(function* () {
          if (mountsNewHostPath(before.mounts, next.mounts)) {
            yield* requireRelayPermissionEffect({
              permission: "relay.files.write",
              relayId: data.relayId,
              user,
            })
          }
          // Made before the config names them, so its Relay knows them
          // when it's told which volumes the config mounts.
          const volumes = saved.mounts?.volumes ?? []
          // A volume already on its Relay holds the files of the Apps that
          // use it, which mounting it reaches, as restoring into it would:
          // it takes the permission that writes each one's files, and one
          // no other App uses, kept from one deleted or made empty, is the
          // Relay's. One made now is new only while its Relay doesn't have
          // it: an earlier try may have made it, and other Apps use it since.
          const mounted = newlyMountedVolumes(before.mounts, next.mounts)
          const usersOf =
            mounted.length > 0 || volumes.length > 0
              ? yield* promiseEffect(() => volumeUsersOf(relay, user.id))
              : null
          for (const volumeId of mounted) {
            const made = volumes.some((volume) => volume.id === volumeId)
            const users = usersOf?.(volumeId) ?? null
            if (users === null) {
              if (made) continue
              return yield* ResourceNotFoundError.make({
                message: "Volume not found on this Relay",
                resource: "volume",
              })
            }
            const others = users.filter((appId) => appId !== data.appId)
            if (others.length > 0) {
              yield* promiseEffect(() =>
                requireAppsPermission(
                  user,
                  data.relayId,
                  others,
                  "instance.files.write",
                  "Other Apps keep their files on this volume; mounting it takes permission to change each one's files"
                )
              )
            } else if (!made) {
              // Making a volume took this already.
              yield* requireRelayPermissionEffect({
                permission: "relay.configure",
                relayId: data.relayId,
                user,
              })
            }
          }
          // One an earlier try made is kept as it is now, renamed or not.
          const absent = volumes.filter(
            (volume) => (usersOf?.(volume.id) ?? null) === null
          )
          if (absent.length > 0) {
            yield* promiseEffect(() => makeKilnVolumes(subject, relay, absent))
          }
        }),
      environmentEdits,
      loginsChanged ? registryLogins : undefined
    )
  )
  const summary = configSummary(saved.before, config)
  if (loginsChanged) summary.fields.push("registryLogins")
  return {
    changed: true,
    summary,
    config,
    ports: saved.ports,
    variables: saved.change && what(saved.change),
  }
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
  const [persistedRelays, grants, records, tunnelNames, brickNames] =
    await Promise.all([
      listPersistedRelays(),
      isPlatformAdmin(user) ? Promise.resolve([]) : listUserGrants(user.id),
      runAppEffect("apps.directory", listAppRecordsEffect()),
      runAppEffect(
        "primaryAddresses.tunnelNames",
        loadPrimaryTunnelNamesEffect("app")
      ),
      runAppEffect("apps.directory.bricks", listAppBrickNamesEffect()),
    ])
  const primaryTunnelNames = new Map(
    tunnelNames.map(({ instanceId, name }) => [instanceId, name])
  )
  const relayNames = new Map(
    persistedRelays
      .filter((relay) => relay.enabled)
      .map((relay) => [relay.id, relay.name])
  )
  const readable = records.filter(
    (record) =>
      relayNames.has(record.relayId) &&
      hasAppPermission(user, grants, record, "app.read")
  )
  const owners = await runAppEffect(
    "apps.directory.owners",
    instanceOwnersEffect(
      user,
      "app",
      readable.map((record) => ({ id: record.appId, relayId: record.relayId }))
    )
  )
  return readable.flatMap((record) => {
    const relayName = relayNames.get(record.relayId)
    if (!relayName) return []
    const key = instanceOwnerKey(record.relayId, record.appId)
    return [
      {
        /** The name of the Brick it follows, or null for none. */
        brickName: brickNames.get(key) ?? null,
        id: record.appId,
        createdAt: record.createdAt,
        permissions: appPermissions.filter((permission) =>
          hasAppPermission(user, grants, record, permission)
        ),
        name: record.name,
        owner: owners.get(key) ?? null,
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
): Promise<{
  canReadPeople: boolean
  canTransfer: boolean
  row: AppOwnerRow | undefined
}> {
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
    // What every owner may do, except in a read-only workspace, where it
    // keeps its owner for now.
    canTransfer:
      isPlatformAdmin(user) ||
      (app.owner_id === user.id &&
        hasAppPermission(user, grants, data, "app.delete")),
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
  const { canReadPeople, canTransfer, row } = await readableAppOwner(user, data)
  return {
    canTransfer,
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
    environmentEdits?: EnvironmentEdits | undefined
    registryLogins?: ReadonlyArray<string> | undefined
  }) => input.appId,
  name: "app.config.update",
  alsoLocks: (input) => [
    ...(input.environmentEdits?.approve ?? []).map((g) =>
      shared("variable:" + g.source.id)
    ),
    ...[...new Set(input.registryLogins)].map((id) =>
      shared(registryLoginKey(id))
    ),
  ],
  lock: { part: "config" },
  doing: "Changing this App's configuration",
  permission: () => "app.manage",
  run: async (user, data, subject) => {
    const { changed, config, variables, summary } =
      await updateAppConfigHandler(user, data, subject)
    publishAppChange(data.relayId, false)
    return { changed, config, variables, summary }
  },
  summary: ({ summary }) => summary,
  // Variables named as they already stand save nothing, and change nothing.
  changed: ({ changed }) => changed,
})

/**
 * The answers of its Brick the App can change, for those who may: they are
 * part of its environment. A secret's is left out.
 */
export async function getAppBrickSettingsHandler(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string }
) {
  const { app } = await authorizedAppFor(user, data, "app.manage")
  const { readAppBrickSettings } =
    await import("@/server/app-brick-settings.server")
  return {
    brick: app.brick ? { name: app.brick.name } : null,
    ...(await readAppBrickSettings(app)),
  }
}

// Changes answers of the Brick the App follows, from its page and the CLI
// alike.
export const changeAppBrickSettings = resourceOperation({
  kind: "app",
  id: (input: {
    appId: string
    relayId: string
    settings: Readonly<Record<string, BrickInputValue>>
  }) => input.appId,
  name: "app.brick.configure",
  lock: { part: "config" },
  // An answer may be its group's, so it stays in the group it is in.
  alsoLocks: (input) => [
    lockAs(resourceKey("app", input.relayId, input.appId), { part: "group" }),
  ],
  doing: "Changing this App's Brick settings",
  permission: () => "app.manage",
  run: async (user, data, subject) => {
    const { app, relay } = await authorizedAppFor(user, data, "app.manage")
    const { saveAppBrickSettings } =
      await import("@/server/app-brick-settings.server")
    const saved = await saveAppBrickSettings(app, data.settings, subject)
    publishAppChange(relay.id, false)
    return saved
  },
  changed: ({ variables }) => variables > 0,
  summary: ({ variables }) => ({ fields: [], variables }),
})

// What the App mounts, changed one mount at a time, from its page and the
// CLI alike. A new volume it mounts is made as part of the change, under
// the ID its key gives it, holding that volume and its Relay; one made for
// a change that then can't be saved stays, empty, and the same change
// tried again uses it.
export const changeAppMounts = resourceOperation({
  kind: "app",
  id: (input: {
    appId: string
    changes: ReadonlyArray<AppMountChange>
    relayId: string
  }) => input.appId,
  name: "app.mounts.change",
  lock: { part: "config" },
  // Each volume it mounts, made now or already there, so which Apps use
  // one can't change between deciding who may mount it and saving.
  alsoLocks: (input) => {
    const volumeIds = changedMountVolumeIds(input.appId, input.changes)
    return volumeIds.length === 0
      ? []
      : [
          shared(relayKey(input.relayId)),
          ...volumeIds.map((id) =>
            exclusive(resourceKey("volume", input.relayId, id))
          ),
        ]
  },
  doing: "Changing what this App mounts",
  permission: () => "app.manage",
  run: async (user, data, subject) => {
    const { changed, config } = await updateAppConfigHandler(
      user,
      {
        appId: data.appId,
        config: {},
        mounts: data.changes,
        relayId: data.relayId,
      },
      subject
    )
    if (changed) {
      publishAppChange(data.relayId, false)
      // Which volumes the App uses shows on the Relay's Volumes page.
      publishRealtimeChange({
        audience: { kind: "relays", relayIds: [data.relayId] },
        scope: { relayId: data.relayId },
        topics: ["relay-volumes"],
        type: "hearth.invalidate",
      })
    }
    return { changed, mounts: config.mounts }
  },
  // Mounts named as they already stand save nothing, and change nothing.
  changed: ({ changed }) => changed,
})

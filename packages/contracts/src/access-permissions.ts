import { z } from "zod"

import type { ResourceKind, ResourceType, ScopeType } from "./instance-kind.js"

// A tunnel is no scope yet: its own permissions come with the permission
// model (docs/instances.md, step 14).
export const permissionScopeTypes = [
  "relay",
  "instance",
  "database",
  "app",
] as const satisfies ReadonlyArray<ScopeType>
export const permissionScopeTypeSchema = z.enum(permissionScopeTypes)
export type PermissionScopeType = (typeof permissionScopeTypes)[number]
// Scopes people can be invited to. An app is reached only through its Relay
// or by owning it.
export const accessGrantScopeTypes = [
  "relay",
  "instance",
  "database",
] as const satisfies ReadonlyArray<ScopeType>
export const accessGrantScopeTypeSchema = z.enum(accessGrantScopeTypes)
export type AccessGrantScopeType = (typeof accessGrantScopeTypes)[number]

export const permissionSelectionSchema = z
  .object({
    kind: z.enum(["permission", "collection"]),
    key: z.string().min(1).max(128),
  })
  .strict()
export const permissionSelectionsSchema = z
  .array(permissionSelectionSchema)
  .max(256)
export type PermissionSelection = z.infer<typeof permissionSelectionSchema>

export const legacyAccessPermissions = [
  "relay.read",
  "relay.configure",
  "relay.delete",
  "access.invite",
  "access.manage",
  "instance.read",
  "instance.console.read",
  "instance.console.write",
  "instance.files.read",
  "instance.files.write",
  "instance.delete",
  "instance.power",
  "instance.settings",
  "instance.logs.share",
  "instance.network.read",
  "instance.network.write",
  "instance.network.public-port.write",
  "instance.sftp.connect",
  "database.read",
  "database.create",
  "database.credentials.read",
  "database.credentials.rotate",
  "database.delete",
  "database.network.read",
  "database.network.write",
  "database.network.public-port.write",
  "database.dump.export",
  "database.dump.import",
  "backup.read",
  "backup.create",
  "backup.download",
  "backup.restore",
  "backup.delete",
  "schedule.read",
  "schedule.create",
  "schedule.execute",
  "schedule.update",
  "schedule.delete",
] as const

export const accessPermissions = [
  "access.policies",
  ...legacyAccessPermissions,
  "access.read",
  "preset.read",
  "preset.create",
  "preset.manage",
  "instance.create",
  "instance.configuration.read",
  "instance.configuration.write",
  "instance.limits.write",
  "instance.power.start",
  "instance.power.stop",
  "instance.power.restart",
  "instance.power.kill",
  "instance.deploy",
  "instance.files.delete",
  "instance.files.chmod",
  "instance.logs.read",
  "instance.terminal",
  "instance.tunnel.rename",
  "relay.update",
  "relay.pause",
  "relay.connections.read",
  "relay.connections.manage",
  "relay.audit.read",
  "relay.logs.read",
  "relay.terminal",
  "relay.files.read",
  "relay.files.write",
  "relay.files.mount",
  "database.data.read",
  "database.data.write",
  "app.read",
  "app.create",
  "app.manage",
  "app.delete",
] as const
export type AccessPermission = (typeof accessPermissions)[number]
Object.freeze(accessPermissions)
Object.freeze(legacyAccessPermissions)

/**
 * relay/instance/database/app permissions belong to one resource kind and
 * carry that kind's base visibility. shared permissions (access, presets,
 * backups, schedules) apply wherever they are assigned and carry the target's
 * visibility. App permissions are granted on a Relay, for all of its apps.
 *
 * every permissions are what every kind of instance has, under one
 * `instance.*` name. They reach each instance their grant covers and carry
 * that instance's visibility: `instance.files.*` is a game server's files on
 * that game server, and on a Relay every game server's and every App's. Only
 * what one kind alone has keeps that kind's name.
 */
export type PermissionFamily =
  | "relay"
  | "instance"
  | "database"
  | "app"
  | "shared"
  | "every"

export interface PermissionDefinition {
  readonly key: AccessPermission
  readonly label: string
  readonly description: string
  readonly block: string
  readonly family: PermissionFamily
  readonly scopeTypes: readonly PermissionScopeType[]
  readonly implies: readonly AccessPermission[]
  readonly supportedCapabilities: readonly string[]
  readonly compatibilityOnly: boolean
}
export interface PermissionCollection {
  readonly key: string
  readonly label: string
  readonly scopeTypes: readonly PermissionScopeType[]
  readonly selections: readonly PermissionSelection[]
  /** Members expand for this resource kind even when selected at Relay scope. */
  readonly childScope?: PermissionScopeType
}
export interface PermissionPreset extends PermissionCollection {
  readonly description: string
}

const allScopes = Object.freeze([...permissionScopeTypes])
const grantScopes = Object.freeze([...accessGrantScopeTypes])
const instanceScopes = Object.freeze(["relay", "instance"] as const)
const databaseScopes = Object.freeze(["relay", "database"] as const)
const appScopes = Object.freeze(["relay", "app"] as const)
const relayScopes = Object.freeze(["relay"] as const)

const implicationEdges: Partial<
  Record<AccessPermission, readonly AccessPermission[]>
> = {
  "access.invite": ["access.read", "preset.create"],
  "access.manage": ["access.invite"],
  "preset.create": ["preset.read"],
  "preset.manage": ["preset.create"],
  "instance.console.write": ["instance.console.read"],
  "instance.files.write": ["instance.files.read"],
  "instance.files.delete": ["instance.files.read"],
  "instance.files.chmod": ["instance.files.read"],
  "instance.sftp.connect": ["instance.files.read"],
  "instance.power": ["instance.power.kill"],
  "instance.power.stop": ["instance.power.start"],
  "instance.power.restart": ["instance.power.stop"],
  "instance.power.kill": ["instance.power.restart"],
  "instance.settings": [
    "instance.configuration.write",
    "instance.limits.write",
  ],
  "instance.configuration.write": ["instance.configuration.read"],
  "instance.logs.share": ["instance.logs.read"],
  "instance.network.write": ["instance.network.read"],
  "instance.network.public-port.write": ["instance.network.write"],
  "database.credentials.rotate": ["database.credentials.read"],
  "database.network.write": ["database.network.read"],
  "database.network.public-port.write": ["database.network.write"],
  "database.data.write": ["database.data.read"],
  "backup.create": ["backup.read"],
  "backup.download": ["backup.read"],
  "backup.restore": ["backup.read"],
  "backup.delete": ["backup.read"],
  "schedule.create": ["schedule.read"],
  "schedule.update": ["schedule.read"],
  "schedule.execute": ["schedule.read"],
  "schedule.delete": ["schedule.read"],
  "relay.connections.manage": ["relay.connections.read"],
  "relay.files.write": ["relay.files.read"],
}

/** Explicit editor block and family for every permission; no naming heuristics. */
const permissionPlacement: Record<
  AccessPermission,
  readonly [block: string, family: PermissionFamily]
> = {
  "relay.read": ["overview", "relay"],
  "relay.configure": ["relay.configuration", "relay"],
  "relay.update": ["relay.configuration", "relay"],
  "relay.pause": ["relay.configuration", "relay"],
  "relay.delete": ["resource.deletion", "relay"],
  "relay.connections.read": ["relay.connections", "relay"],
  "relay.connections.manage": ["relay.connections", "relay"],
  "relay.audit.read": ["relay.activity", "relay"],
  "relay.logs.read": ["relay.logs", "relay"],
  "relay.terminal": ["relay.terminal", "relay"],
  "relay.files.read": ["relay.files", "relay"],
  "relay.files.write": ["relay.files", "relay"],
  "relay.files.mount": ["relay.files", "relay"],
  "instance.create": ["resource.creation", "relay"],
  "database.create": ["resource.creation", "relay"],
  "access.policies": ["access", "shared"],
  "access.read": ["access", "shared"],
  "access.invite": ["access", "shared"],
  "access.manage": ["access", "shared"],
  "preset.read": ["preset", "shared"],
  "preset.create": ["preset", "shared"],
  "preset.manage": ["preset", "shared"],
  "backup.read": ["backup", "shared"],
  "backup.create": ["backup", "shared"],
  "backup.download": ["backup", "shared"],
  "backup.restore": ["backup", "shared"],
  "backup.delete": ["backup", "shared"],
  "schedule.read": ["schedule", "shared"],
  "schedule.create": ["schedule", "shared"],
  "schedule.execute": ["schedule", "shared"],
  "schedule.update": ["schedule", "shared"],
  "schedule.delete": ["schedule", "shared"],
  "instance.read": ["overview", "instance"],
  "instance.console.read": ["instance.console", "instance"],
  "instance.console.write": ["instance.console", "instance"],
  "instance.files.read": ["instance.files", "every"],
  "instance.files.write": ["instance.files", "every"],
  "instance.files.delete": ["instance.files", "every"],
  "instance.files.chmod": ["instance.files", "every"],
  "instance.sftp.connect": ["instance.files", "instance"],
  "instance.delete": ["resource.deletion", "instance"],
  "instance.power": ["instance.power", "instance"],
  "instance.power.start": ["instance.power", "every"],
  "instance.power.stop": ["instance.power", "every"],
  "instance.power.restart": ["instance.power", "every"],
  "instance.power.kill": ["instance.power", "every"],
  "instance.deploy": ["instance.deploy", "every"],
  "instance.settings": ["instance.configuration", "instance"],
  "instance.configuration.read": ["instance.configuration", "instance"],
  "instance.configuration.write": ["instance.configuration", "instance"],
  "instance.limits.write": ["instance.limits", "every"],
  "instance.logs.read": ["instance.logs", "every"],
  "instance.logs.share": ["instance.logs", "instance"],
  "instance.network.read": ["instance.network", "instance"],
  "instance.network.write": ["instance.network", "every"],
  "instance.network.public-port.write": ["instance.network", "instance"],
  "instance.terminal": ["instance.terminal", "every"],
  "instance.tunnel.rename": ["instance.tunnel", "every"],
  "database.read": ["overview", "database"],
  "database.credentials.read": ["database.credentials", "database"],
  "database.credentials.rotate": ["database.credentials", "database"],
  "database.delete": ["resource.deletion", "database"],
  "database.network.read": ["database.network", "database"],
  "database.network.write": ["database.network", "database"],
  "database.network.public-port.write": ["database.network", "database"],
  "database.dump.export": ["database.dump", "database"],
  "database.dump.import": ["database.dump", "database"],
  "database.data.read": ["database.data", "database"],
  "database.data.write": ["database.data", "database"],
  "app.read": ["overview", "app"],
  "app.create": ["resource.creation", "relay"],
  "app.manage": ["app.manage", "app"],
  "app.delete": ["resource.deletion", "app"],
}

const familyScopes: Record<
  Exclude<PermissionFamily, "every">,
  readonly PermissionScopeType[]
> = {
  relay: relayScopes,
  instance: instanceScopes,
  database: databaseScopes,
  app: appScopes,
  // People, presets, backups and schedules live on resources people can be
  // invited to, never on one app.
  shared: grantScopes,
}

/** Base visibility a family always carries; shared permissions take the target's. */
const familyVisibility: Record<PermissionFamily, AccessPermission | null> = {
  relay: "relay.read",
  instance: "instance.read",
  database: "database.read",
  app: "app.read",
  shared: null,
  every: null,
}

/**
 * Shared blocks assigned at Relay scope that operate on child resources also
 * reveal those children. Managing people or presets on a Relay does not.
 */
const relayScopeChildVisibility: Record<string, readonly AccessPermission[]> = {
  backup: ["instance.read", "database.read"],
  schedule: ["instance.read", "database.read"],
}

/**
 * The blocks every kind of instance takes. `scopes` is where one can be
 * granted: a Relay, and each kind of instance people can be invited to that
 * has it. `reaches` is the kinds it covers from a Relay, which it reveals
 * there. Files: a game server's and an App's, and an App is reached only
 * through its Relay. Changing its network: a game server's ports and web
 * routes, and an App's web routes; where an App is served is read with the
 * App itself. Power, deploying, resource limits, the terminal and reading
 * logs: a game server's, a database's and an App's. Sharing a log is a game
 * server's console's alone. Its name in a tunnel: a game server's, a
 * database's and an App's.
 */
const everyInstanceBlocks: Record<
  string,
  {
    readonly scopes: readonly PermissionScopeType[]
    readonly reaches: readonly AccessPermission[]
  }
> = {
  "instance.files": {
    scopes: instanceScopes,
    reaches: ["instance.read", "app.read"],
  },
  "instance.network": {
    scopes: instanceScopes,
    reaches: ["instance.read", "app.read"],
  },
  "instance.power": {
    scopes: grantScopes,
    reaches: ["instance.read", "database.read", "app.read"],
  },
  "instance.deploy": {
    scopes: grantScopes,
    reaches: ["instance.read", "database.read", "app.read"],
  },
  "instance.limits": {
    scopes: grantScopes,
    reaches: ["instance.read", "database.read", "app.read"],
  },
  "instance.terminal": {
    scopes: grantScopes,
    reaches: ["instance.read", "database.read", "app.read"],
  },
  "instance.tunnel": {
    scopes: grantScopes,
    reaches: ["instance.read", "database.read", "app.read"],
  },
  // An App's owner reads its logs on the App itself.
  "instance.logs": {
    scopes: [...grantScopes, "app"],
    reaches: ["instance.read", "database.read", "app.read"],
  },
}

/**
 * The permission a power action takes, said in one place. It is the same on
 * a game server, a database and an App.
 */
export function instancePowerPermission(
  action: "kill" | "restart" | "start" | "stop"
): AccessPermission {
  return `instance.power.${action}`
}

/**
 * What making an instance of each kind takes, all of it held on the Relay
 * it's made on. An App can run any container, with whatever that reaches on
 * the Relay's host, so making one takes configuring Apps there too.
 */
export const instanceCreatePermissions = {
  server: ["instance.create"],
  app: ["app.create", "app.manage"],
  database: ["database.create"],
} as const satisfies Record<ResourceKind, readonly AccessPermission[]>

/** Legacy umbrella permissions kept only so migrated selections stay valid. */
const compatibilityOnlyPermissions: ReadonlySet<AccessPermission> = new Set([
  "instance.power",
  "instance.settings",
])

const permissionCopy: Record<
  AccessPermission,
  Pick<PermissionDefinition, "label" | "description">
> = {
  "relay.read": {
    label: "View Relay",
    description: "See Relay status and basic details.",
  },
  "relay.configure": {
    label: "Configure Relay",
    description: "Change Relay settings and connection details.",
  },
  "relay.delete": {
    label: "Remove Relay",
    description: "Remove the Relay from Hearth.",
  },
  "access.policies": {
    label: "Adjust policies",
    description:
      "Set security rules on individual instances. Shared rules still apply.",
  },
  "access.read": {
    label: "View users",
    description: "See who has access and their assigned permissions.",
  },
  "access.invite": {
    label: "Invite users",
    description: "Invite people to use this resource.",
  },
  "access.manage": {
    label: "Manage access",
    description: "Change permissions and revoke user access.",
  },
  "preset.read": {
    label: "View presets",
    description: "See saved permission presets.",
  },
  "preset.create": {
    label: "Create or copy presets",
    description: "Save reusable permission choices for this resource.",
  },
  "preset.manage": {
    label: "Manage presets",
    description: "Edit or delete presets. Changes apply to linked assignments.",
  },
  "instance.read": {
    label: "View server",
    description: "See server status and basic details.",
  },
  "instance.create": {
    label: "Create servers",
    description: "Provision new servers on this Relay.",
  },
  "instance.console.read": {
    label: "View console",
    description: "Read live server console output.",
  },
  "instance.console.write": {
    label: "Send commands",
    description: "Run commands in the server console.",
  },
  "instance.files.read": {
    label: "View and download files",
    description:
      "Browse files and download their contents: a game server's, and on a Relay every game server's and App's.",
  },
  "instance.files.write": {
    label: "Edit files",
    description:
      "Create, upload, edit, copy, move, and rename files. An App's files can reach the Relay's host.",
  },
  "instance.files.delete": {
    label: "Delete files",
    description: "Remove files and folders.",
  },
  "instance.files.chmod": {
    label: "Change file permissions",
    description: "Change which users can read, write, or run server files.",
  },
  "instance.sftp.connect": {
    label: "Connect using SFTP",
    description:
      "Browse files with an SFTP client. File changes need the matching file permissions.",
  },
  "instance.delete": {
    label: "Delete server",
    description: "Permanently remove the server and its data.",
  },
  "instance.power": {
    label: "Control server power",
    description: "Start, stop, restart, or force stop the server.",
  },
  "instance.power.start": {
    label: "Start",
    description:
      "Start one that is stopped: a game server, a database, or an App.",
  },
  "instance.power.stop": {
    label: "Stop",
    description: "Shut it down gracefully. Also allows starting it.",
  },
  "instance.power.restart": {
    label: "Restart",
    description:
      "Stop and start it. Also allows starting and stopping it separately.",
  },
  "instance.power.kill": {
    label: "Force stop",
    description:
      "Stop it immediately. Also allows starting, stopping, and restarting it.",
  },
  "instance.deploy": {
    label: "Deploy",
    description:
      "Deploy it again as it is set up: a game server, a database, or an App. Its image is pulled again and its container replaced.",
  },
  "instance.settings": {
    label: "Manage server settings",
    description: "Change startup configuration and resource limits.",
  },
  "instance.configuration.read": {
    label: "View configuration",
    description: "See the server’s startup settings and Brick configuration.",
  },
  "instance.configuration.write": {
    label: "Manage configuration",
    description: "Change startup settings and switch Bricks.",
  },
  "instance.limits.write": {
    label: "Manage resource limits",
    description:
      "Change its memory, CPU, and disk limits: a game server's, a database's, or an App's.",
  },
  "instance.logs.read": {
    label: "View logs",
    description:
      "Read its deployment logs and its containers' output: a game server's, a database's, or an App's.",
  },
  "instance.logs.share": {
    label: "Share logs",
    description: "Publish server logs through a shareable link.",
  },
  "instance.terminal": {
    label: "Open terminal",
    description:
      "Run a shell inside a game server's, database's, or App's container. An App's shell can reach the Relay's host.",
  },
  "instance.tunnel.rename": {
    label: "Rename in tunnels",
    description:
      "Change the name it has in a tunnel it's connected to: a game server's, a database's, or an App's.",
  },
  "instance.network.read": {
    label: "View server network",
    description: "See the server’s addresses, ports, and routes.",
  },
  "instance.network.write": {
    label: "Manage network",
    description:
      "Change a game server’s network settings and web routes, and an App’s web routes.",
  },
  "instance.network.public-port.write": {
    label: "Assign public ports",
    description:
      "Assign ports that make the server reachable outside its private network.",
  },
  "database.read": {
    label: "View database",
    description: "See database status and basic details.",
  },
  "database.create": {
    label: "Create databases",
    description: "Provision new databases on this Relay.",
  },
  "database.credentials.read": {
    label: "View database credentials",
    description: "Reveal the username and password used to connect.",
  },
  "database.credentials.rotate": {
    label: "Reset database password",
    description: "Generate a new password for database connections.",
  },
  "database.delete": {
    label: "Delete database",
    description: "Permanently remove the database and its data.",
  },
  "database.network.read": {
    label: "View database network",
    description:
      "See which game servers, Apps, and databases are connected to the database.",
  },
  "database.network.write": {
    label: "Manage database network",
    description:
      "Connect or disconnect game servers, Apps, and databases. Also requires each one's own network access: managing a game server's network, managing an App, or managing the other database's network.",
  },
  "database.network.public-port.write": {
    label: "Open database to the internet",
    description:
      "Give the database a public address and port that anyone can reach with TLS and its login, or close it again.",
  },
  "database.dump.export": {
    label: "Export database data",
    description: "Download a database dump for migration or safekeeping.",
  },
  "database.dump.import": {
    label: "Import database data",
    description: "Load a database dump into the database.",
  },
  "database.data.read": {
    label: "Browse database tables",
    description: "View tables, columns, and rows in the viewer.",
  },
  "database.data.write": {
    label: "Edit database tables",
    description: "Edit rows and run SQL queries in the viewer.",
  },
  "app.read": {
    label: "View apps",
    description: "See apps, their containers, and how they are configured.",
  },
  "app.create": {
    label: "Create apps",
    description:
      "Add apps on this Relay. Only works together with Configure apps.",
  },
  "app.manage": {
    label: "Configure apps",
    description:
      "Change the source, environment, and published ports of every app on this Relay. Apps can run any container, with the access that gives on the Relay's host.",
  },
  "app.delete": {
    label: "Delete apps",
    description: "Remove apps, their containers, and their data.",
  },
  "backup.read": {
    label: "View backups",
    description: "See available backups and their status.",
  },
  "backup.create": {
    label: "Create backups",
    description: "Save a new backup of this resource.",
  },
  "backup.download": {
    label: "Download backups",
    description: "Download backup files.",
  },
  "backup.restore": {
    label: "Restore backups",
    description: "Replace current data with a saved backup.",
  },
  "backup.delete": {
    label: "Delete backups",
    description: "Remove saved backups.",
  },
  "schedule.read": {
    label: "View schedules",
    description: "See scheduled tasks and their run history.",
  },
  "schedule.create": {
    label: "Create schedules",
    description: "Set up tasks to run automatically.",
  },
  "schedule.execute": {
    label: "Run schedules",
    description: "Start a scheduled task immediately.",
  },
  "schedule.update": {
    label: "Edit schedules",
    description: "Change scheduled tasks and when they run.",
  },
  "schedule.delete": {
    label: "Delete schedules",
    description: "Remove scheduled tasks.",
  },
  "relay.update": {
    label: "Update Relay",
    description: "Install a newer version of the Relay software.",
  },
  "relay.pause": {
    label: "Pause or resume Relay",
    description: "Disable or re-enable Hearth’s connection to this Relay.",
  },
  "relay.connections.read": {
    label: "View Relay connections",
    description: "See paired clients and pending pairing invitations.",
  },
  "relay.connections.manage": {
    label: "Manage Relay connections",
    description: "Pair clients, change their access, and revoke connections.",
  },
  "relay.audit.read": {
    label: "View Relay activity",
    description: "Read the Relay’s activity history.",
  },
  "relay.files.read": {
    label: "View host files",
    description:
      "Browse and download files anywhere on the Relay’s host, including system configuration and secrets.",
  },
  "relay.files.write": {
    label: "Edit host files",
    description:
      "Create, upload, edit, move, and delete files anywhere on the Relay’s host. Equivalent to root on the host.",
  },
  "relay.files.mount": {
    label: "Mount host files",
    description:
      "Restart the Relay with its host’s filesystem mounted, so host files can be browsed.",
  },
  "relay.terminal": {
    label: "Open host terminal",
    description: "Run a root shell on the Relay’s host node.",
  },
  "relay.logs.read": {
    label: "View Relay logs",
    description: "Watch the Relay container’s live output.",
  },
}

function everyInstanceScopes(block: string): readonly PermissionScopeType[] {
  const scopes = everyInstanceBlocks[block]?.scopes
  if (!scopes) throw new Error(`No scopes for every-instance block: ${block}`)
  return scopes
}

/** Stable IDs are an allowlist, never wildcard patterns. */
export const permissionCatalog: readonly PermissionDefinition[] = Object.freeze(
  accessPermissions.map((key) => {
    const [block, family] = permissionPlacement[key]
    const implies = [...(implicationEdges[key] ?? [])]
    const visibility = familyVisibility[family]
    if (visibility && visibility !== key) implies.push(visibility)
    return Object.freeze({
      key,
      ...permissionCopy[key],
      block,
      family,
      scopeTypes:
        family === "every" ? everyInstanceScopes(block) : familyScopes[family],
      implies: Object.freeze([...new Set(implies)]),
      supportedCapabilities: Object.freeze(
        block === "database.dump"
          ? ["database.logical-backups"]
          : block === "database.data"
            ? ["database.sql"]
            : []
      ),
      compatibilityOnly: compatibilityOnlyPermissions.has(key),
    })
  })
)

const definitions = new Map(
  permissionCatalog.map((entry) => [entry.key, entry])
)

/**
 * The kinds of instance a permission reaches when granted on a Relay, for
 * one every kind takes; none for any other.
 */
export function permissionRelayReach(
  permission: AccessPermission
): ReadonlyArray<ResourceType> {
  const definition = definitions.get(permission)
  if (definition?.family !== "every") return []
  return (everyInstanceBlocks[definition.block]?.reaches ?? []).map(
    (visibility) =>
      visibility === "app.read"
        ? "app"
        : visibility === "database.read"
          ? "database"
          : "instance"
  )
}

export function accessPermissionSupported(
  permission: string,
  scopeType: PermissionScopeType,
  capabilities?: readonly string[]
): permission is AccessPermission {
  const definition = definitions.get(permission as AccessPermission)
  return (
    !!definition &&
    definition.scopeTypes.includes(scopeType) &&
    (capabilities === undefined ||
      definition.supportedCapabilities.every((capability) =>
        capabilities.includes(capability)
      ))
  )
}

const blockLabels: Record<string, string> = {
  overview: "Overview",
  "instance.power": "Power",
  "instance.deploy": "Deployments",
  "instance.limits": "Resource limits",
  "instance.terminal": "Terminal",
  "instance.tunnel": "Tunnels",
  "instance.console": "Console",
  "instance.files": "Files",
  "instance.logs": "Logs",
  "instance.configuration": "Configuration",
  "instance.network": "Networking",
  access: "People and access",
  preset: "Presets",
  backup: "Backups",
  schedule: "Schedules",
  "database.credentials": "Database credentials",
  "database.network": "Database networking",
  "database.dump": "Database data",
  "database.data": "Database tables",
  "app.manage": "App configuration",
  "resource.deletion": "Resource deletion",
  "resource.creation": "Resource creation",
  "relay.configuration": "Relay configuration",
  "relay.connections": "Relay connections",
  "relay.activity": "Relay activity",
  "relay.logs": "Relay logs",
  "relay.terminal": "Host terminal",
  "relay.files": "Host files",
}
export const permissionBlocks = Object.freeze(
  [...new Set(permissionCatalog.map((entry) => entry.block))].map((key) =>
    Object.freeze({
      key,
      label: blockLabels[key] ?? key,
      permissions: Object.freeze(
        permissionCatalog
          .filter((entry) => entry.block === key && !entry.compatibilityOnly)
          .map((entry) => entry.key)
      ),
    })
  )
)

function selection(
  kind: PermissionSelection["kind"],
  key: string
): PermissionSelection {
  return Object.freeze({ kind, key })
}

export const permissionCollections: readonly PermissionCollection[] =
  Object.freeze([
    ...permissionBlocks.map((block) =>
      Object.freeze({
        key: `${block.key}.all`,
        label: `All ${block.label.toLowerCase()}`,
        scopeTypes: Object.freeze(
          permissionScopeTypes.filter((scope) =>
            block.permissions.some((key) =>
              accessPermissionSupported(key, scope)
            )
          )
        ),
        selections: Object.freeze(
          block.permissions.map((key) => selection("permission", key))
        ),
      })
    ),
    ...permissionScopeTypes.map((scope) =>
      Object.freeze({
        key: `${scope}.all`,
        label: `All ${scope} permissions`,
        scopeTypes: familyScopes[scope],
        ...(scope === "relay" ? {} : { childScope: scope }),
        selections: Object.freeze(
          permissionBlocks
            .filter((block) =>
              block.permissions.some((key) =>
                accessPermissionSupported(key, scope)
              )
            )
            .map((block) => selection("collection", `${block.key}.all`))
        ),
      })
    ),
    Object.freeze({
      key: "all",
      label: "All permissions",
      scopeTypes: allScopes,
      selections: Object.freeze(
        permissionBlocks.map((block) =>
          selection("collection", `${block.key}.all`)
        )
      ),
    }),
  ])
const collections = new Map(
  permissionCollections.map((entry) => [entry.key, entry])
)

/** Fails closed on stale IDs and malformed/cyclic catalog definitions. */
export function validatePermissionCatalog(
  catalog: readonly PermissionDefinition[] = permissionCatalog,
  groups: readonly PermissionCollection[] = permissionCollections
): void {
  const nodes = new Map<string, string[]>()
  for (const entry of catalog) {
    const key = `permission:${entry.key}`
    if (nodes.has(key)) throw new Error(`Duplicate permission: ${entry.key}`)
    nodes.set(
      key,
      entry.implies.map((id) => `permission:${id}`)
    )
  }
  for (const entry of groups) {
    const key = `collection:${entry.key}`
    if (nodes.has(key)) throw new Error(`Duplicate collection: ${entry.key}`)
    nodes.set(
      key,
      entry.selections.map((child) => `${child.kind}:${child.key}`)
    )
  }
  const complete = new Set<string>()
  const visiting = new Set<string>()
  function visit(key: string): void {
    if (complete.has(key)) return
    if (visiting.has(key)) throw new Error(`Permission catalog cycle: ${key}`)
    const children = nodes.get(key)
    if (!children)
      throw new Error(`Unknown permission catalog reference: ${key}`)
    visiting.add(key)
    for (const child of children) visit(child)
    visiting.delete(key)
    complete.add(key)
  }
  for (const key of nodes.keys()) visit(key)
}
validatePermissionCatalog()

const closures = new Map<AccessPermission, readonly AccessPermission[]>()
function implicationClosure(
  key: AccessPermission
): readonly AccessPermission[] {
  const cached = closures.get(key)
  if (cached) return cached
  const result = Object.freeze([
    ...new Set([
      key,
      ...definitions.get(key)!.implies.flatMap(implicationClosure),
    ]),
  ])
  closures.set(key, result)
  return result
}
for (const key of accessPermissions) implicationClosure(key)

/** Collections retain future opt-in in storage; this produces only today's effective IDs. */
export function expandPermissionSelections(
  selections: readonly PermissionSelection[],
  scopeType: PermissionScopeType,
  capabilities?: readonly string[]
): AccessPermission[] {
  const scope = permissionScopeTypeSchema.parse(scopeType)
  const parsed = permissionSelectionsSchema.parse(selections)
  const result = new Set<AccessPermission>()
  function expand(
    item: PermissionSelection,
    selectedScope: PermissionScopeType,
    nested: boolean
  ): void {
    if (item.kind === "permission") {
      if (!definitions.has(item.key as AccessPermission))
        throw new Error(`Unknown permission: ${item.key}`)
      if (!accessPermissionSupported(item.key, selectedScope, capabilities)) {
        if (nested) return
        throw new Error(
          `Permission ${item.key} is unsupported for ${selectedScope}`
        )
      }
      for (const permission of implicationClosure(item.key))
        result.add(permission)
      const definition = definitions.get(item.key as AccessPermission)!
      // Shared permissions reveal the target they are assigned to, never secrets.
      if (definition.family === "shared") {
        result.add(`${selectedScope}.read`)
        if (selectedScope === "relay")
          for (const child of relayScopeChildVisibility[definition.block] ?? [])
            result.add(child)
      }
      // What every instance has reveals the instance it is assigned to.
      if (definition.family === "every" && selectedScope !== "relay")
        result.add(`${selectedScope}.read`)
      // From a Relay it reaches every kind that has it, and reveals those.
      if (scope === "relay")
        for (const reached of everyInstanceBlocks[definition.block]?.reaches ??
          [])
          result.add(reached)
      return
    }
    const group = collections.get(item.key)
    if (!group) throw new Error(`Unknown permission collection: ${item.key}`)
    if (!group.scopeTypes.includes(selectedScope)) {
      if (nested) return
      throw new Error(
        `Collection ${item.key} is unsupported for ${selectedScope}`
      )
    }
    const groupScope = group.childScope ?? selectedScope
    for (const child of group.selections) expand(child, groupScope, true)
  }
  for (const item of parsed) expand(item, scope, false)
  // Any Relay-scope assignment reveals the Relay it was granted on.
  if (scope === "relay" && result.size > 0) result.add("relay.read")
  return accessPermissions.filter((key) => result.has(key))
}

export const builtinPermissionPresets: readonly PermissionPreset[] =
  Object.freeze([
    Object.freeze({
      key: "kiln.observer",
      label: "Observer",
      description:
        "Inspect status, console, configuration, networks, backups, and schedules. Does not include downloading files, backups, or credentials.",
      scopeTypes: grantScopes,
      selections: Object.freeze(
        [
          "overview.all",
          "instance.console.read",
          "instance.configuration.read",
          "instance.logs.read",
          "instance.network.read",
          "database.network.read",
          "backup.read",
          "schedule.read",
        ].map((key) =>
          selection(key.endsWith(".all") ? "collection" : "permission", key)
        )
      ),
    }),
    Object.freeze({
      key: "kiln.operator",
      label: "Operator",
      description:
        "Operate servers, files, networks, backups, and schedules without managing people or deleting resources.",
      scopeTypes: grantScopes,
      selections: Object.freeze(
        [
          "overview.all",
          "instance.power.restart",
          "instance.console.all",
          "instance.files.all",
          "instance.logs.all",
          "instance.network.write",
          "database.network.write",
          "backup.all",
          "schedule.all",
        ].map((key) =>
          selection(key.endsWith(".all") ? "collection" : "permission", key)
        )
      ),
    }),
    Object.freeze({
      key: "kiln.administrator",
      label: "Administrator",
      description:
        "All current and future permissions in this scope. Does not transfer ownership or grant platform authority.",
      scopeTypes: grantScopes,
      selections: Object.freeze([selection("collection", "all")]),
    }),
  ])

/** Defaults compose across resource kinds; omitted unsupported options are explicit at this boundary. */
export function builtinPresetSelections(
  key: string,
  scopeType: PermissionScopeType
): PermissionSelection[] {
  const preset = builtinPermissionPresets.find((entry) => entry.key === key)
  if (!preset) throw new Error(`Unknown built-in preset: ${key}`)
  permissionScopeTypeSchema.parse(scopeType)
  return preset.selections
    .filter((entry) =>
      entry.kind === "permission"
        ? accessPermissionSupported(entry.key, scopeType)
        : collections.get(entry.key)?.scopeTypes.includes(scopeType)
    )
    .map((entry) => ({ ...entry }))
}

/** Relay actions a read-only machine client may perform; Relay enforces the same list. */
export const relayReadOnlyMachineActions = [
  "relay.read",
  "relay.audit.read",
  "relay.pairing.list",
  "relay.clients.list",
  "brick.read",
  "database.read",
  "database.dump.export",
  "backup.read",
  "backup.download",
  "schedule.read",
  "instance.read",
  "instance.console.read",
  "app.read",
  "instance.sftp.connect",
  "instance.files.list",
  "instance.files.read",
  "instance.files.download",
  "instance.network.read",
  "instance.logs.read",
] as const

/** Human authority required to delegate a Relay machine client's unrestricted resource scope. */
export function permissionsForRelayClientPolicy(
  role: "custom" | "full_access" | "read_only",
  actions: readonly string[] = []
): AccessPermission[] {
  const required = new Set<AccessPermission>()
  const requireAll = () => {
    for (const permission of accessPermissions) required.add(permission)
  }
  if (role === "full_access") requireAll()
  else
    for (const action of role === "read_only"
      ? relayReadOnlyMachineActions
      : actions) {
      let permissions: readonly string[]
      switch (action) {
        case "relay.pairing.create":
        case "relay.clients.update":
          requireAll()
          continue
        case "relay.pairing.list":
        case "relay.clients.list":
          permissions = ["relay.connections.read"]
          break
        case "relay.pairing.revoke":
        case "relay.clients.revoke":
          permissions = ["relay.connections.manage"]
          break
        case "relay.rename":
          permissions = ["relay.configure"]
          break
        case "relay.read":
          permissions = ["relay.read", "instance.configuration.read"]
          break
        case "brick.read":
          permissions = ["instance.create"]
          break
        case "instance.create":
          permissions = [
            ...expandPermissionSelections(
              [{ kind: "collection", key: "instance.all" }],
              "relay"
            ),
            "instance.create",
          ]
          break
        case "instance.rename":
          permissions = ["instance.configuration.write"]
          break
        case "instance.files.list":
        case "instance.files.download":
          permissions = ["instance.files.read"]
          break
        case "relay.files.download":
          permissions = ["relay.files.read"]
          break
        case "relay.files.upload":
          permissions = ["relay.files.write"]
          break
        case "instance.files.create":
        case "instance.files.rename":
        case "instance.files.upload":
        case "instance.files.upload-url":
          permissions = ["instance.files.write"]
          break
        case "schedule.write":
          permissions = [
            "schedule.create",
            "schedule.update",
            "schedule.execute",
            "schedule.delete",
          ]
          break
        default:
          permissions = [action]
      }
      for (const permission of permissions) {
        if (!accessPermissionSupported(permission, "relay"))
          throw new Error(`Unknown machine permission: ${permission}`)
        for (const implied of expandPermissionSelections(
          [{ kind: "permission", key: permission }],
          "relay"
        ))
          required.add(implied)
      }
    }
  return [...required]
}

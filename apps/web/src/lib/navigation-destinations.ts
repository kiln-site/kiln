import type { ComponentType } from "react"
import {
  Activity,
  Bell,
  Building2,
  CalendarDays,
  CircleUserRound,
  CloudCog,
  Container,
  CreditCard,
  Folder,
  FolderDown,
  FolderGit2,
  FolderSync,
  Globe2,
  HardDrive,
  HeartPulse,
  History,
  LayoutDashboard,
  ListTodo,
  Monitor,
  Network,
  Palette,
  Rocket,
  ScrollText,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Siren,
  SlidersHorizontal,
  SquareChevronRight,
  Table2,
  TerminalSquare,
  Users,
  Variable,
} from "lucide-react"
import {
  accessPermissionSupported,
  type PermissionScopeType,
} from "@workspace/contracts/access-permissions"
import type { DatabaseEngine } from "@workspace/contracts/database-engines"

import {
  AppKindIcon,
  DatabaseKindIcon,
  GroupKindIcon,
  InstancesKindIcon,
  RelayKindIcon,
  ServerKindIcon,
  TunnelKindIcon,
} from "@/components/instance-kind-icon"
import type { AccessPermission } from "@/lib/permissions"
import { grantHasPermission } from "@/lib/permissions"

export type NavigationIcon = ComponentType<{ className?: string }>

export interface NavigationDestination {
  icon: NavigationIcon
  keywords: ReadonlyArray<string>
  label: string
  to: string
}

export type InfrastructureDestinationAccess =
  | "app-read"
  | "database-read"
  | "deployments"
  | "domains"
  | "instance-read"
  | "instances"
  | "manage-relays"
  | "registries"
  | "sources"
  | "tunnels"

export interface NavigationAccessCapabilities {
  canManageAccess: boolean
  canManageRelays: boolean
  pendingScopes?: readonly {
    relayId: string
    resourceType: "relay" | "instance" | "database"
    resourceId: string
    invitationId: string
  }[]
  grants: ReadonlyArray<{
    relayId: string
    resourceId: string
    resourceType: PermissionScopeType
    permissions: readonly AccessPermission[]
  }>
  canAdministerKiln: boolean
  isPlatformAdmin: boolean
  canAddRelays: boolean
  /** Whether this Kiln has any workspace besides its own. */
  usesWorkspaces: boolean
}

// Tabs render in this order, with a divider wherever `group` changes.
export const infrastructureDestinations = [
  {
    access: "manage-relays",
    group: "overview",
    icon: LayoutDashboard,
    keywords: ["infrastructure", "summary", "setup"],
    label: "Overview",
    to: "/infra/overview",
  },
  {
    access: "manage-relays",
    group: "resources",
    icon: RelayKindIcon,
    keywords: ["infrastructure", "nodes"],
    label: "Relays",
    to: "/infra/relays",
  },
  {
    access: "instances",
    group: "resources",
    icon: InstancesKindIcon,
    keywords: ["infrastructure", "all", "servers", "apps", "databases"],
    label: "Instances",
    to: "/infra/instances",
  },
  {
    access: "instances",
    group: "resources",
    icon: GroupKindIcon,
    keywords: ["infrastructure", "instance groups", "stacks"],
    label: "Groups",
    to: "/infra/groups",
  },
  {
    access: "database-read",
    group: "resources",
    icon: DatabaseKindIcon,
    keywords: ["infrastructure", "mysql"],
    label: "Databases",
    to: "/infra/databases",
    // Listed under Instances; the link opens it filtered to this kind.
    tab: false,
  },
  {
    access: "instance-read",
    group: "resources",
    icon: ServerKindIcon,
    keywords: ["infrastructure", "instances", "servers"],
    // Users see "Game Servers"; the code keeps "servers". See AGENTS.md Naming.
    label: "Game Servers",
    to: "/infra/servers",
    // Listed under Instances; the link opens it filtered to this kind.
    tab: false,
  },
  {
    access: "app-read",
    group: "resources",
    icon: AppKindIcon,
    keywords: ["infrastructure", "docker", "compose", "containers"],
    label: "Apps",
    to: "/infra/apps",
    // Listed under Instances; the link opens it filtered to this kind.
    tab: false,
  },
  {
    access: "tunnels",
    group: "network",
    icon: TunnelKindIcon,
    keywords: ["infrastructure", "tailscale", "tailnet", "vpn", "private"],
    label: "Tunnels",
    to: "/infra/tunnels",
  },
  {
    access: "domains",
    group: "network",
    icon: Globe2,
    keywords: ["infrastructure", "cloudflare", "urls", "dns", "vanity"],
    label: "Domains",
    to: "/infra/domains",
  },
  {
    access: "sources",
    group: "network",
    icon: FolderGit2,
    keywords: ["infrastructure", "github", "git", "repositories"],
    label: "Sources",
    to: "/infra/sources",
  },
  {
    access: "registries",
    group: "network",
    icon: Container,
    keywords: [
      "infrastructure",
      "docker",
      "images",
      "private",
      "logins",
      "ghcr",
    ],
    label: "Registries",
    to: "/infra/registries",
  },
  {
    access: "deployments",
    group: "network",
    icon: Rocket,
    keywords: ["infrastructure", "deploys", "github", "commits", "releases"],
    label: "Deployments",
    to: "/infra/deployments",
  },
] as const satisfies ReadonlyArray<
  NavigationDestination & {
    access: InfrastructureDestinationAccess
    group: "network" | "overview" | "resources"
    /** False for a list reached by its link but shown under another tab. */
    tab?: boolean
  }
>

// Tabs render in this order, with a divider wherever `group` changes.
export const automationDestinations = [
  {
    group: "calendar",
    icon: CalendarDays,
    keywords: ["automations", "dates"],
    label: "Calendar",
    to: "/automations/calendar",
  },
  {
    group: "automations",
    icon: ListTodo,
    keywords: ["automations", "tasks"],
    label: "Schedules",
    to: "/automations/schedules",
  },
  {
    group: "automations",
    icon: FolderSync,
    keywords: ["automations", "synchronize"],
    label: "Sync",
    to: "/automations/sync",
  },
  {
    group: "history",
    icon: History,
    keywords: ["automations", "runs"],
    label: "History",
    to: "/automations/history",
  },
] as const satisfies ReadonlyArray<
  NavigationDestination & { group: "automations" | "calendar" | "history" }
>

export const monitoringDestinations = [
  { icon: Activity, label: "Uptime", to: "/monitoring/uptime" },
  {
    icon: Siren,
    keywords: ["channels", "discord", "webhook"],
    label: "Alerts",
    to: "/monitoring/alerts",
  },
  {
    icon: SlidersHorizontal,
    label: "Settings",
    to: "/monitoring/settings",
  },
] as const

export const backupDestinations = [
  { icon: History, label: "Runs", to: "/backups/runs" },
  { icon: CloudCog, label: "Destinations", to: "/backups/destinations" },
  { icon: SlidersHorizontal, label: "Settings", to: "/backups/settings" },
] as const

export const settingsDestinations = [
  {
    icon: Palette,
    keywords: ["settings", "theme", "color"],
    label: "Appearance",
    to: "/settings/appearance",
  },
  {
    icon: FolderDown,
    keywords: ["settings", "downloads", "editor"],
    label: "Files",
    to: "/settings/files",
  },
  {
    icon: Bell,
    keywords: ["settings", "push", "alerts", "security", "vulnerabilities"],
    label: "Notifications",
    to: "/settings/notifications",
  },
  {
    icon: CircleUserRound,
    keywords: ["settings", "profile", "security"],
    label: "Account",
    to: "/settings/account",
  },
  {
    icon: Building2,
    keywords: ["settings", "team", "members", "plan", "limits"],
    label: "Workspaces",
    to: "/settings/workspaces",
  },
  {
    icon: CreditCard,
    keywords: ["settings", "plan", "subscription"],
    label: "Billing",
    to: "/settings/billing",
  },
] as const satisfies ReadonlyArray<NavigationDestination>

/** Settings, without workspaces while this Kiln has only its own. */
export function shownSettingsDestinations({
  usesWorkspaces,
}: Pick<NavigationAccessCapabilities, "usesWorkspaces">) {
  return settingsDestinations.filter(
    ({ to }) => usesWorkspaces || to !== "/settings/workspaces"
  )
}

export type ServerDestinationId =
  | "console"
  | "files"
  | "info"
  | "logs"
  | "network"
  | "startup"
  | "terminal"

export interface ServerDestination extends NavigationDestination {
  id: ServerDestinationId
  permission: AccessPermission
}

export const serverDestinations = [
  {
    icon: TerminalSquare,
    id: "console",
    keywords: ["terminal"],
    label: "Console",
    permission: "instance.console.read",
    to: "/server/$serverId/console",
  },
  {
    // A shell in its container; the console is its own process.
    icon: SquareChevronRight,
    id: "terminal",
    keywords: ["shell", "bash", "exec"],
    label: "Terminal",
    permission: "instance.terminal",
    to: "/server/$serverId/terminal",
  },
  {
    // Its deployments' logs; its own output is the console.
    icon: ScrollText,
    id: "logs",
    keywords: ["deployments", "install", "redeploy"],
    label: "Logs",
    permission: "instance.logs.read",
    to: "/server/$serverId/logs",
  },
  {
    icon: Folder,
    id: "files",
    keywords: ["browser", "storage"],
    label: "Files",
    permission: "instance.files.read",
    to: "/server/$serverId/files/$",
  },
  {
    icon: Rocket,
    id: "startup",
    keywords: ["configuration", "variables"],
    label: "Startup",
    permission: "instance.configuration.read",
    to: "/server/$serverId/startup",
  },
  {
    icon: Network,
    id: "network",
    keywords: ["ports", "allocation"],
    label: "Network",
    permission: "instance.network.read",
    to: "/server/$serverId/network",
  },
  {
    icon: SlidersHorizontal,
    id: "info",
    keywords: ["settings", "details"],
    label: "Info",
    permission: "instance.read",
    to: "/server/$serverId/info",
  },
] as const satisfies ReadonlyArray<ServerDestination>

interface AccessibleServer {
  id: string
  relayId: string
}

export function accessibleDestinationsForServer(
  instance: AccessibleServer,
  capabilities: NavigationAccessCapabilities
): ReadonlyArray<ServerDestination> {
  const destinations: ReadonlyArray<ServerDestination> = serverDestinations
  return destinations.filter((destination) =>
    canAccessServerDestination(capabilities, instance, destination.id)
  )
}

export function canAccessServerDestination(
  capabilities: NavigationAccessCapabilities,
  instance: Pick<AccessibleServer, "id" | "relayId">,
  destinationId: ServerDestinationId
): boolean {
  const destination = serverDestinations.find(
    (candidate) => candidate.id === destinationId
  )
  if (!destination) return false
  return canAccessInstancePermission(
    capabilities,
    instance,
    destination.permission
  )
}

export function canAccessInstancePermission(
  capabilities: NavigationAccessCapabilities,
  instance: Pick<AccessibleServer, "id" | "relayId">,
  permission: AccessPermission
): boolean {
  if (capabilities.isPlatformAdmin) return true
  return capabilities.grants.some(
    (grant) =>
      grant.relayId === instance.relayId &&
      grantHasPermission(grant, permission) &&
      ((grant.resourceType === "relay" &&
        grant.resourceId === instance.relayId) ||
        (grant.resourceType === "instance" && grant.resourceId === instance.id))
  )
}

export type TunnelDestinationId = "connected" | "info" | "logs" | "terminal"

export interface TunnelDestination extends NavigationDestination {
  id: TunnelDestinationId
  permission: AccessPermission
}

export const tunnelDestinations = [
  {
    icon: SlidersHorizontal,
    id: "info",
    keywords: ["details", "settings", "tlds", "login", "tailscale", "gateways"],
    label: "Info",
    permission: "instance.read",
    to: "/tunnel/$tunnelId/info",
  },
  {
    icon: Network,
    id: "connected",
    keywords: ["members", "names", "dns"],
    label: "Connected",
    permission: "instance.read",
    to: "/tunnel/$tunnelId/connected",
  },
  {
    icon: ScrollText,
    id: "logs",
    keywords: ["output", "coredns", "tailscale", "deployments"],
    label: "Logs",
    permission: "instance.logs.read",
    to: "/tunnel/$tunnelId/logs",
  },
  {
    icon: SquareChevronRight,
    id: "terminal",
    keywords: ["shell", "exec"],
    label: "Terminal",
    permission: "instance.terminal",
    to: "/tunnel/$tunnelId/terminal",
  },
] as const satisfies ReadonlyArray<TunnelDestination>

/**
 * A tunnel's pages the viewer may open, from what they may do with it
 * (`tunnelPermissionsOf`).
 */
export function accessibleDestinationsForTunnel(
  permissions: ReadonlyArray<AccessPermission>
): ReadonlyArray<TunnelDestination> {
  const destinations: ReadonlyArray<TunnelDestination> = tunnelDestinations
  return destinations.filter((destination) =>
    permissions.includes(destination.permission)
  )
}

export function tunnelDestinationHref(
  destination: TunnelDestination,
  instanceId: string
): string {
  return destination.to.replace("$tunnelId", encodeURIComponent(instanceId))
}

export type DatabaseDestinationId =
  | "info"
  | "logs"
  | "network"
  | "terminal"
  | "viewer"

export interface DatabaseDestination extends NavigationDestination {
  // Engines the destination applies to; every engine when omitted.
  engines?: ReadonlyArray<DatabaseEngine>
  id: DatabaseDestinationId
  permission: AccessPermission
}

export const databaseDestinations = [
  {
    icon: SlidersHorizontal,
    id: "info",
    keywords: ["settings", "credentials", "details"],
    label: "Info",
    permission: "database.read",
    to: "/db/$databaseId/info",
  },
  {
    icon: TerminalSquare,
    id: "terminal",
    keywords: ["console", "shell", "cli", "psql", "mysql"],
    label: "Terminal",
    permission: "instance.terminal",
    to: "/db/$databaseId/terminal",
  },
  {
    icon: Network,
    id: "network",
    keywords: ["servers", "connections"],
    label: "Network",
    permission: "database.network.read",
    to: "/db/$databaseId/network",
  },
  {
    engines: ["mysql", "mariadb", "postgres"],
    icon: Table2,
    id: "viewer",
    keywords: ["tables", "rows", "sql", "query"],
    label: "Viewer",
    permission: "database.data.read",
    to: "/db/$databaseId/viewer",
  },
  {
    icon: ScrollText,
    id: "logs",
    keywords: ["output", "container", "errors"],
    label: "Logs",
    permission: "instance.logs.read",
    to: "/db/$databaseId/logs",
  },
] as const satisfies ReadonlyArray<DatabaseDestination>

type AccessibleDatabase = {
  engine: DatabaseEngine
  id: string
  relayId: string
}

export function accessibleDestinationsForDatabase(
  database: AccessibleDatabase,
  capabilities: NavigationAccessCapabilities
): ReadonlyArray<DatabaseDestination> {
  const destinations: ReadonlyArray<DatabaseDestination> = databaseDestinations
  return destinations.filter(
    (destination) =>
      (!destination.engines || destination.engines.includes(database.engine)) &&
      canAccessDatabasePermission(
        capabilities,
        database,
        destination.permission
      )
  )
}

export function canAccessDatabasePermission(
  capabilities: NavigationAccessCapabilities,
  database: Pick<AccessibleDatabase, "id" | "relayId">,
  permission: AccessPermission
): boolean {
  if (capabilities.isPlatformAdmin) return true
  return capabilities.grants.some(
    (grant) =>
      grant.relayId === database.relayId &&
      grantHasPermission(grant, permission) &&
      ((grant.resourceType === "relay" &&
        grant.resourceId === database.relayId) ||
        (grant.resourceType === "database" && grant.resourceId === database.id))
  )
}

export function databaseDestinationHref(
  destination: DatabaseDestination,
  instanceId: string
): string {
  return destination.to.replace("$databaseId", encodeURIComponent(instanceId))
}

export type AppDestination = (typeof appDestinations)[number]
export type AppDestinationId = AppDestination["id"]

export const appDestinations = [
  {
    icon: SlidersHorizontal,
    id: "info",
    keywords: [
      "overview",
      "settings",
      "details",
      "source",
      "dockerfile",
      "compose",
      "image",
      "environment",
      "deploy",
      "delete",
    ],
    label: "Info",
    permission: "app.read",
    to: "/app/$appId/info",
  },
  {
    icon: TerminalSquare,
    id: "terminal",
    keywords: ["console", "shell", "exec", "bash"],
    label: "Terminal",
    permission: "instance.terminal",
    to: "/app/$appId/terminal",
  },
  {
    icon: Network,
    id: "network",
    keywords: ["ports", "domains", "web routes", "databases"],
    label: "Network",
    permission: "app.read",
    to: "/app/$appId/network",
  },
  {
    icon: Folder,
    id: "files",
    keywords: ["data", "volumes", "upload"],
    label: "Files",
    permission: "instance.files.read",
    to: "/app/$appId/files/$",
  },
  {
    icon: ScrollText,
    id: "logs",
    keywords: ["deployment", "output", "containers", "errors"],
    label: "Logs",
    permission: "instance.logs.read",
    to: "/app/$appId/logs",
  },
] as const satisfies ReadonlyArray<
  NavigationDestination & { id: string; permission: AccessPermission }
>

// Granted on the app's Relay, for all of its apps, or by owning the app.
export function canAccessAppPermission(
  capabilities: NavigationAccessCapabilities,
  app: { id: string; relayId: string },
  permission: AccessPermission
): boolean {
  if (capabilities.isPlatformAdmin) return true
  return capabilities.grants.some(
    (grant) =>
      grant.relayId === app.relayId &&
      (grant.resourceType === "relay" ||
        (grant.resourceType === "app" && grant.resourceId === app.id)) &&
      grantHasPermission(grant, permission)
  )
}

export function accessibleDestinationsForApp(
  app: { id: string; relayId: string },
  capabilities: NavigationAccessCapabilities
): ReadonlyArray<AppDestination> {
  return appDestinations.filter((destination) =>
    canAccessAppPermission(capabilities, app, destination.permission)
  )
}

export function appDestinationHref(
  destination: AppDestination,
  instanceId: string
): string {
  return destination.to
    .replace("$appId", encodeURIComponent(instanceId))
    .replace(/\/\$$/u, "")
}

export type RelayDestinationId =
  | "info"
  | "connections"
  | "terminal"
  | "desktop"
  | "volumes"
  | "files"
  | "logs"

export interface RelayDestination extends NavigationDestination {
  id: RelayDestinationId
  permission: AccessPermission
}

export const relayDestinations = [
  {
    icon: SlidersHorizontal,
    id: "info",
    keywords: [
      "settings",
      "details",
      "node",
      "version",
      "proxy",
      "traefik",
      "database",
      "sqlite",
    ],
    label: "Info",
    permission: "relay.read",
    to: "/relay/$relayId/info",
  },
  {
    icon: Network,
    id: "connections",
    keywords: ["dial in", "dial out", "priority", "fallback", "control"],
    label: "Connections",
    permission: "relay.read",
    to: "/relay/$relayId/connections",
  },
  {
    icon: TerminalSquare,
    id: "terminal",
    keywords: ["shell", "ssh", "host", "node"],
    label: "Terminal",
    permission: "relay.terminal",
    to: "/relay/$relayId/terminal",
  },
  {
    icon: Monitor,
    id: "desktop",
    keywords: ["screen", "gui", "remote", "rdp", "vnc", "display", "node"],
    label: "Desktop",
    permission: "relay.terminal",
    to: "/relay/$relayId/desktop",
  },
  {
    icon: HardDrive,
    id: "volumes",
    keywords: ["docker", "storage", "data", "persistent", "mounts"],
    label: "Volumes",
    permission: "relay.read",
    to: "/relay/$relayId/volumes",
  },
  {
    icon: Folder,
    id: "files",
    keywords: ["host", "filesystem", "editor", "upload", "download"],
    label: "Files",
    permission: "relay.files.read",
    to: "/relay/$relayId/files",
  },
  {
    icon: ScrollText,
    id: "logs",
    keywords: ["output", "container", "errors"],
    label: "Logs",
    permission: "relay.logs.read",
    to: "/relay/$relayId/logs",
  },
] as const satisfies ReadonlyArray<RelayDestination>

export const homeDestinations = [
  {
    icon: LayoutDashboard,
    label: "Dashboard",
    to: "/dashboard",
    keywords: ["home", "kiln", "dashboard"],
  },
  {
    icon: HeartPulse,
    label: "Monitoring",
    to: "/monitoring",
    keywords: ["health", "down", "status"],
  },
  {
    icon: Variable,
    label: "Variables",
    to: "/variables",
    keywords: ["environment", "personal", "secrets"],
  },
] as const satisfies ReadonlyArray<NavigationDestination>

/** Kiln's pages for everyone, less those this person has nothing on. */
export function accessibleHomeDestinations(
  capabilities: NavigationAccessCapabilities
) {
  return homeDestinations.filter(
    ({ to }) => to !== "/monitoring" || canAccessMonitoring(capabilities)
  )
}

export const adminPages = [
  {
    icon: Users,
    label: "Users",
    to: "/kiln/users",
    keywords: ["access", "invitations"],
  },
  {
    icon: Building2,
    label: "Workspaces",
    to: "/kiln/workspaces",
    keywords: ["plans", "limits", "quotas", "provisioning", "customers"],
  },
  {
    icon: ShieldAlert,
    label: "Security",
    to: "/kiln/security",
    keywords: ["cve", "recovery", "vulnerabilities"],
  },
  {
    icon: ShieldCheck,
    label: "Policies",
    to: "/kiln/policies",
    keywords: ["rules", "security"],
  },
  {
    icon: Settings2,
    label: "Settings",
    to: "/kiln/settings",
    keywords: ["configuration", "installation", "platform settings"],
  },
] as const

export const systemDestination = {
  icon: SlidersHorizontal,
  label: "System",
  to: "/kiln/system",
  keywords: ["hearth", "mysql", "cache", "traefik", "repair", "services"],
} as const

export const systemPages = [
  systemDestination,
  {
    icon: Table2,
    id: "viewer",
    keywords: ["kiln", "hearth", "database", "tables", "rows", "sql", "query"],
    label: "Viewer",
    to: "/kiln/viewer",
  },
  {
    icon: ScrollText,
    id: "logs",
    keywords: ["kiln", "hearth", "output", "errors"],
    label: "Logs",
    to: "/kiln/logs",
  },
  {
    icon: TerminalSquare,
    id: "terminal",
    keywords: ["kiln", "shell", "mysql", "valkey", "traefik"],
    label: "Terminal",
    to: "/kiln/terminal",
  },
] as const

export const kilnDestinations = [...systemPages, ...adminPages] as const

// Granted on the Relay itself.
export function canAccessRelayPermission(
  capabilities: NavigationAccessCapabilities,
  relayId: string,
  permission: AccessPermission
): boolean {
  if (capabilities.isPlatformAdmin) return true
  return capabilities.grants.some(
    (grant) =>
      grant.relayId === relayId &&
      grant.resourceType === "relay" &&
      grant.resourceId === relayId &&
      grantHasPermission(grant, permission)
  )
}

export function accessibleDestinationsForRelay(
  relay: { id: string },
  capabilities: NavigationAccessCapabilities
): ReadonlyArray<RelayDestination> {
  const destinations: ReadonlyArray<RelayDestination> = relayDestinations
  return destinations.filter((destination) =>
    canAccessRelayPermission(capabilities, relay.id, destination.permission)
  )
}

export function relayDestinationHref(
  destination: RelayDestination,
  instanceId: string
): string {
  return destination.to.replace("$relayId", encodeURIComponent(instanceId))
}

export function accessibleInfrastructureDestinations(
  capabilities: NavigationAccessCapabilities
) {
  return infrastructureDestinations.filter((destination) =>
    canAccessInfrastructureDestination(capabilities, destination)
  )
}

export function canAccessInfrastructureDestination(
  capabilities: NavigationAccessCapabilities,
  destination: (typeof infrastructureDestinations)[number]
): boolean {
  if (destination.access === "manage-relays") {
    // A pending Relay invitation opens only the Relays list, where the
    // invitation row lives; it does not unlock the rest of the section.
    return (
      capabilities.canManageRelays ||
      (destination.to === "/infra/relays" &&
        capabilities.pendingScopes?.some(
          (scope) => scope.resourceType === "relay"
        ) === true)
    )
  }
  if (destination.access === "tunnels") {
    // A grant on a Relay reaches its tunnels, as it reaches all else there.
    return (
      capabilities.isPlatformAdmin ||
      hasScopedPermission(capabilities, "instance.read", ["relay"])
    )
  }
  if (destination.access === "sources") {
    // Sources feed syncs. Each person's sources are their own.
    return canUseSyncs(capabilities)
  }
  if (destination.access === "registries") {
    // Saved logins are used by every App of a Relay, so whoever manages
    // them all there.
    return (
      capabilities.isPlatformAdmin ||
      hasScopedPermission(capabilities, "app.manage", ["relay"])
    )
  }
  if (destination.access === "domains") {
    // Each person's Cloudflare connections are their own, for the game
    // servers and apps they reach.
    return (
      capabilities.isPlatformAdmin ||
      hasScopedPermission(capabilities, "instance.read", [
        "instance",
        "relay",
      ]) ||
      hasScopedPermission(capabilities, "instance.create", ["relay"]) ||
      hasScopedPermission(capabilities, "app.read", ["relay", "app"])
    )
  }
  if (destination.access === "deployments") {
    // App deployments and game servers' installs and reinstalls.
    return (
      hasScopedPermission(capabilities, "app.read", ["relay", "app"]) ||
      hasScopedPermission(capabilities, "instance.read", ["instance", "relay"])
    )
  }
  if (destination.access === "instances") {
    // Every game server, App and database together, and the groups they're
    // in: open to anyone who can open any one kind's list.
    return infrastructureDestinations.some(
      (kind) =>
        (kind.access === "app-read" ||
          kind.access === "database-read" ||
          kind.access === "instance-read") &&
        canAccessInfrastructureDestination(capabilities, kind)
    )
  }
  // Creating Apps on a Relay takes configuring them, which sees them.
  if (destination.access === "app-read") {
    return hasScopedPermission(capabilities, "app.read", ["relay", "app"])
  }
  // Game servers and databases also open for people who can only create
  // there; the create action is what they came for.
  if (destination.access === "instance-read") {
    return (
      capabilities.pendingScopes?.some(
        (scope) => scope.resourceType === "instance"
      ) === true ||
      hasScopedPermission(capabilities, "instance.read", [
        "instance",
        "relay",
      ]) ||
      hasScopedPermission(capabilities, "instance.create", ["relay"])
    )
  }
  return (
    capabilities.pendingScopes?.some(
      (scope) => scope.resourceType === "database"
    ) === true ||
    hasScopedPermission(capabilities, "database.read", ["database", "relay"]) ||
    hasScopedPermission(capabilities, "database.create", ["relay"])
  )
}

export function canAccessAccessManagement(
  capabilities: NavigationAccessCapabilities
): boolean {
  return (
    capabilities.canManageAccess ||
    [
      "access.read",
      "access.invite",
      "access.manage",
      "preset.read",
      "preset.create",
      "preset.manage",
    ].some((permission) =>
      hasScopedPermission(capabilities, permission as AccessPermission)
    )
  )
}

export function canAccessAutomations(
  capabilities: NavigationAccessCapabilities
): boolean {
  return (
    hasScopedPermission(capabilities, "schedule.read") ||
    canUseSyncs(capabilities)
  )
}

/** Syncs write files, so they're for whoever may edit files somewhere. */
function canUseSyncs(capabilities: NavigationAccessCapabilities): boolean {
  return (
    capabilities.isPlatformAdmin ||
    capabilities.canManageRelays ||
    hasScopedPermission(capabilities, "instance.files.write", [
      "instance",
      "relay",
    ]) ||
    hasScopedPermission(capabilities, "relay.files.write", ["relay"])
  )
}

export function canAccessBackups(
  capabilities: NavigationAccessCapabilities
): boolean {
  return (
    hasScopedPermission(capabilities, "backup.read") ||
    hasScopedPermission(capabilities, "app.read", ["relay", "app"])
  )
}

/** Alerts and uptime of whatever this person can read. */
export function canAccessMonitoring(
  capabilities: NavigationAccessCapabilities
): boolean {
  return (
    capabilities.isPlatformAdmin ||
    capabilities.canAddRelays ||
    capabilities.grants.length > 0
  )
}

/** Whether this person hears about Kiln itself, or a Relay of it. */
export function canAccessKilnAlerts(
  capabilities: NavigationAccessCapabilities
): boolean {
  return hasScopedPermission(capabilities, "relay.read", ["relay"])
}

export function canAccessActivity(
  capabilities: NavigationAccessCapabilities
): boolean {
  return (
    hasScopedPermission(capabilities, "relay.audit.read", ["relay"]) ||
    hasScopedPermission(capabilities, "instance.read", ["instance", "relay"])
  )
}

/** Whether some Relay lets this person create a game server on it. */
export function canCreateGameServers(
  capabilities: NavigationAccessCapabilities
): boolean {
  return hasScopedPermission(capabilities, "instance.create", ["relay"])
}

export function firstAccessibleAppHref(
  capabilities: NavigationAccessCapabilities
): string {
  const infrastructure = accessibleInfrastructureDestinations(capabilities)[0]
  if (infrastructure) return infrastructure.to
  if (canAccessAutomations(capabilities)) return "/automations/schedules"
  if (canAccessBackups(capabilities)) return "/backups/runs"
  if (canAccessMonitoring(capabilities)) return "/monitoring/uptime"
  if (canAccessActivity(capabilities)) return "/activity"
  if (canAccessAccessManagement(capabilities)) return "/access"
  return "/settings/account"
}

function hasScopedPermission(
  capabilities: NavigationAccessCapabilities,
  permission: AccessPermission,
  resourceTypes?: ReadonlyArray<
    NavigationAccessCapabilities["grants"][number]["resourceType"]
  >
): boolean {
  if (capabilities.isPlatformAdmin) return true
  const allowedResourceTypes = resourceTypes ? new Set(resourceTypes) : null
  // Whoever adds a Relay holds every permission on it. Show what it brings
  // from the start instead of after the first pairing.
  if (
    capabilities.canAddRelays &&
    (!allowedResourceTypes || allowedResourceTypes.has("relay")) &&
    accessPermissionSupported(permission, "relay")
  ) {
    return true
  }
  return capabilities.grants.some(
    (grant) =>
      (!allowedResourceTypes || allowedResourceTypes.has(grant.resourceType)) &&
      grantHasPermission(grant, permission)
  )
}

export function serverDestinationHref(
  destination: ServerDestination,
  instanceId: string
): string {
  const serverId = encodeURIComponent(instanceId)
  return destination.to.replace("$serverId", serverId).replace(/\/\$$/u, "/")
}

export function sectionDestinationLabel(
  section: "automations" | "backups" | "infra" | "settings",
  pathname: string
): string | null {
  const destinations = {
    automations: automationDestinations,
    backups: backupDestinations,
    infra: infrastructureDestinations,
    settings: settingsDestinations,
  }[section]
  return (
    destinations.find((destination) => pathname.startsWith(destination.to))
      ?.label ?? null
  )
}

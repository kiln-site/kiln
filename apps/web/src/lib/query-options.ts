import {
  infiniteQueryOptions,
  keepPreviousData,
  mutationOptions,
  queryOptions,
} from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import type {
  RelayConsoleResource,
  RelayFileEntry,
  RelayInstance,
  ResourceKind,
  ResourceType,
} from "@workspace/contracts"

import type { BackupTarget } from "@workspace/contracts"
import { getAccessCapabilities, getInvitationPreview } from "@/server/access"
import type { InvitationReference } from "@/lib/invitation-auth"
import { outdateBackupRuns } from "@/lib/pending-backup-runs"
import { getAppDestinations } from "@/server/app-destinations"
import {
  getAppRegistryLogins,
  getRegistryLogins,
} from "@/server/registry-logins"
import { getVariableScopes, getVariableTable } from "@/server/shared-values"
import { listUsers } from "@/server/users"
import {
  getActivityPage,
  getActivityPeople,
  type ActivityPage,
} from "@/server/activity"
import {
  joinActivityPages,
  normalizeActivityFilters,
  type ActivityFilters,
  type ActivityRange,
} from "@/lib/activity-query"
import {
  getAppBackups,
  getBackupPolicy,
  getBackupRunsPage,
  getBackupUsage,
  getUnfinishedRestores,
} from "@/server/backups"
import { getTagRetention } from "@/server/backup-tag-retention"
import { getBackupStorage } from "@/server/backup-storage"
import {
  getKilnHeartbeat,
  getKilnInstallationId,
  getKilnSettings,
} from "@/server/kiln-settings"
import { getKilnWatch } from "@/server/kiln-watch"
import {
  getLogDrain,
  getLogDrainApps,
  getLogDrainRelays,
} from "@/server/log-drain"
import { getKilnPlatform } from "@/server/platform"
import { getRecoveryCodeStatus } from "@/server/recovery-code"
import {
  getBrickCatalog,
  getBrickIconPresentations,
  getBrickVersions,
  getInstanceRecipe,
  getInstanceStartup,
} from "@/server/bricks"
import {
  getBrickCatalogDetails,
  listBrickCatalogs,
} from "@/server/brick-catalogs"
import {
  getGitHubSourceRepositoryCount,
  getGitHubSources,
  getGitHubSyncOverview,
  getGitHubSyncRuns,
  listGitHubBranches,
  listGitHubFolders,
  listGitHubRepositories,
} from "@/server/github-sync"
import {
  getDomainSettings,
  getRouteDomainSuffixes,
  getInstanceDomain,
  getManualWebHostnames,
  getResourceWebHostnames,
  getWebRoutes,
} from "@/server/domains"
import { getHearthEdge } from "@/server/hearth-edge"
import { getResourceLimitsCapacity } from "@/server/resource-limits"
import {
  getDatabaseBricks,
  getManagedDatabaseCredential,
  getManagedDatabaseContainer,
  getManagedDatabaseDirectory,
} from "@/server/databases"
import { getUiPreferences } from "@/server/preferences"
import {
  getInstanceFavorites,
  setInstanceFavorite,
} from "@/server/instance-favorites"
import { getIconDetails, getIconIndex } from "@/server/icons"
import { iconSubjectKey, type IconSubject } from "@/lib/icons"
import {
  instanceFavoriteKey,
  type InstanceFavorite,
} from "@/lib/instance-favorites"
import { getRelayResources } from "@/server/relay-host"
import { getAppVolumes, getRelayVolumes } from "@/server/relay-volumes"
import { getRelayDockerStorage } from "@/server/relay-docker"
import { fileViewerKind, fileViewerReadsText } from "@/lib/file-viewers"
import { traceFileWork } from "@/lib/file-timing"
import { reconcilePendingPowerSnapshot } from "@/lib/instance-power-state"
import { systemUpdateOverviewRefetchPolicy } from "@/lib/system-update-presence"
import {
  getRelayConnectionState,
  getRelayReachability,
  getRelayDirectoryPage,
  getRelayFileEntry,
  getRelayFile,
  getRelayFileActivity,
  getRelayNodeReadings,
  getRelayProxyModes,
  getRelaySnapshot,
  getRelayTree,
} from "@/server/relay"
import {
  getRelayProxy,
  getRelayConnection,
  getRelayWebRoutes,
  getRelayHostFiles,
  getRelays,
} from "@/server/relays"
import { getTunnels, getTunnelBricks, getTunnelRoot } from "@/server/tunnels"
import { getAuthState } from "@/server/auth"
import type { ReleaseHistoryCursor } from "@/effect/kiln-release-feed"
import type { UpdateEligibility } from "@/server/updates"
import {
  getLatestKilnReleases,
  getRelayRelease,
  getReleaseHistory,
  getUpdateEligibility,
  getUpdateIndicator,
  getUpdateOverview,
} from "@/server/updates"
import { traceUpdaterWork } from "@/lib/updater-timing"
import {
  getResourceOwner,
  getResourceUserCount,
} from "@/server/resource-access"
import {
  getScheduleOptions,
  getSchedules,
  getScheduleVolumeOptions,
} from "@/server/schedules"
import { openWithInfiniteQuery } from "@/lib/page-reads"
import type { RelayFleetSnapshot } from "@/lib/relay-fleet"
import { readRelayReachability } from "@/lib/relay-reachability"
import type { ServerNavigationInput } from "@/lib/server-navigation"
import {
  getInfraServerDirectory,
  getServerNavigation,
} from "@/server/infra-directory"
import { alertPageSize, type AlertScope } from "@/lib/alerts"
import { getUptime, getUptimePreferences } from "@/server/uptime"
import { getAlertChannels } from "@/server/alert-channels"
import {
  getMyWorkspaces,
  getRelayWorkspaces,
  getWorkspace,
  getWorkspaceDirectory,
} from "@/server/workspaces"
import { getAlerts } from "@/server/alerts"
import {
  getAppDeployments,
  getAppDeployStates,
  getAppDeploymentSummary,
  getAppGitHubSourceFile,
  getDeploymentLog,
  getDeployments,
} from "@/server/app-deployments"
import {
  getInstanceGroup,
  getInstanceGroupById,
  getInstanceGroups,
} from "@/server/instance-groups"
import { getTags } from "@/server/tags"
import { getRepositoryKilnFile } from "@/server/kiln-file"
import {
  getAppBricks,
  getAppBrickSettings,
  getAppConfig,
  getAppDirectory,
  getAppOwner,
} from "@/server/apps"
import {
  backupRunScopesEqual,
  backupRunsInputFromQueryKey,
  backupRunsQueryKey,
  normalizeBackupRunsQuery,
  type BackupRunsQuery,
} from "@/lib/backup-runs"

export type UiPreferences = Awaited<ReturnType<typeof getUiPreferences>>

export type RelayConnection = Awaited<
  ReturnType<typeof getRelayConnectionState>
>

const connectedRelayPollDelayMs = 5_000
const disconnectedRelayPollDelayMs = 15_000
const relayPollHeaders = { "x-kiln-request-purpose": "relay-poll" }

export const queryKeys = {
  uptime: {
    all: ["uptime"] as const,
    instance: (id: string) => ["uptime", "instance", id] as const,
    list: ["uptime", "list"] as const,
    preferences: ["uptime", "preferences"] as const,
  },
  alertChannels: ["alert-channels"] as const,
  workspaces: {
    all: ["workspaces"] as const,
    detail: (id: string) => ["workspaces", "detail", id] as const,
    details: ["workspaces", "detail"] as const,
    directory: ["workspaces", "directory"] as const,
    forRelays: ["workspaces", "relays"] as const,
    mine: ["workspaces", "mine"] as const,
  },
  alerts: {
    all: ["alerts"] as const,
    open: ["alerts", "open"] as const,
    resolved: (scope: AlertScope | undefined) =>
      ["alerts", "resolved", scope ?? null] as const,
  },
  securityPolicies: {
    all: ["security-policies"] as const,
    directory: ["security-policies", "directory"] as const,
    instances: ["security-policies", "instance"] as const,
    writeLimit: ["cli-write-limit"] as const,
  },
  linkedClis: ["account", "linked-clis"] as const,
  auth: {
    state: ["auth", "state"] as const,
  },
  access: {
    capabilities: ["access", "capabilities"] as const,
    invitation: (token: string) => ["access", "invitation", token] as const,
  },
  activity: {
    all: ["activity"] as const,
    page: (filters: ActivityFilters) => ["activity", "page", filters] as const,
    people: (range: ActivityRange) => ["activity", "people", range] as const,
  },
  backups: {
    runs: backupRunsQueryKey,
    tagRetention: ["backups", "tag-retention"] as const,
    policy: (relayId: string, target: BackupTarget) =>
      ["backups", "policy", relayId, target.kind, target.id] as const,
    storage: ["backups", "storage"] as const,
    /** An App's backup settings. */
    app: (relayId: string, appId: string) =>
      ["backups", "app", relayId, appId] as const,
    /** Restores whose swap didn't finish, on every Relay. */
    unfinished: ["backups", "unfinished"] as const,
    usage: (relayId: string, target: BackupTarget) =>
      ["backups", "usage", relayId, target.kind, target.id] as const,
  },
  bricks: ["bricks", "catalog"] as const,
  brickIcons: ["bricks", "icons"] as const,
  brickCatalogs: {
    all: ["bricks", "catalogs"] as const,
    detail: (catalogId: string) => ["bricks", "catalogs", catalogId] as const,
  },
  brickVersions: (type: string, variant: string) =>
    ["bricks", "versions", type, variant] as const,
  domains: {
    hostnames: (
      relayId: string,
      resourceType: ResourceType,
      resourceId: string
    ) => ["domains", "hostnames", relayId, resourceType, resourceId] as const,
    instance: (relayId: string, instanceId: string) =>
      ["domains", "instances", relayId, instanceId] as const,
    settings: ["domains", "settings"] as const,
  },
  github: {
    branches: (connectionId: string, repository: string) =>
      ["github-sync", "branches", connectionId, repository] as const,
    folders: (connectionId: string, repository: string, branch: string) =>
      ["github-sync", "folders", connectionId, repository, branch] as const,
    overview: ["github-sync", "overview"] as const,
    repositories: (connectionId: string) =>
      ["github-sync", "repositories", connectionId] as const,
    repositoryCount: (connectionId: string) =>
      ["github-sync", "repository-count", connectionId] as const,
    runs: ["github-sync", "runs"] as const,
    sources: ["github-sync", "sources"] as const,
  },
  registryLogins: {
    all: ["registry-logins"] as const,
    app: (relayId: string, appId: string) =>
      ["registry-logins", "app", relayId, appId] as const,
    list: ["registry-logins", "list"] as const,
  },
  hearthEdge: ["hearth", "edge"] as const,
  // Apart from its source's keys, so their changes don't read the file from
  // GitHub again.
  kilnFile: {
    repository: (connectionId: string, repository: string, branch: string) =>
      ["kiln-file", "repository", connectionId, repository, branch] as const,
  },
  servers: {
    directory: ["servers", "directory"] as const,
    navigation: ["servers", "navigation"] as const,
  },
  // Apart from the app's other keys, so its changes don't fetch the file
  // from GitHub again.
  appGitHubSourceFile: (
    relayId: string,
    appId: string,
    branch: string,
    path: string
  ) => ["app-github-source-file", relayId, appId, branch, path] as const,
  appDeployments: {
    list: (scope: { appId?: string; relayId?: string }) =>
      ["app-deployments", "list", scope] as const,
    // Any kind's deployment log.
    log: (instance: DeploymentInstance, deploymentId: string) =>
      [
        "app-deployments",
        "log",
        instance.kind,
        instance.id,
        deploymentId,
      ] as const,
    // App and game server deployments together.
    all: (scope: DeploymentsScope) =>
      ["app-deployments", "all", scope] as const,
    summary: (relayId: string, appId: string) =>
      ["app-deployments", "summary", relayId, appId] as const,
    // A game server's or a database's updates; an App's are in its summary.
    updates: (relayId: string, instanceId: string) =>
      ["app-deployments", "updates", relayId, instanceId] as const,
    states: ["app-deployments", "states"] as const,
  },
  apps: {
    all: ["apps"] as const,
    config: (relayId: string, appId: string) =>
      ["apps", relayId, appId, "config"] as const,
    // Under its config, which it is read again with.
    brickSettings: (relayId: string, appId: string) =>
      ["apps", relayId, appId, "config", "brick-settings"] as const,
    directory: ["apps", "directory"] as const,
  },
  instanceGroups: {
    all: ["instance-groups"] as const,
    list: ["instance-groups", "list"] as const,
    group: (groupId: string) => ["instance-groups", "group", groupId] as const,
    of: (kind: string, relayId: string, instanceId: string) =>
      ["instance-groups", relayId, kind, instanceId] as const,
  },
  databases: {
    all: ["databases"] as const,
    credential: (relayId: string, databaseId: string) =>
      ["databases", relayId, databaseId, "credential"] as const,
    directory: ["databases", "directory"] as const,
    // Outside "databases", so list refreshes don't measure the volume again.
    container: (relayId: string, databaseId: string) =>
      ["database-container", relayId, databaseId] as const,
  },
  fileActivity: (relayId: string, instanceId: string) =>
    ["file-activity", relayId, instanceId] as const,
  relay: {
    all: ["relay"] as const,
    connection: ["relay", "connection"] as const,
    reachability: ["relay", "reachability"] as const,
    console: (relayId: string, resource: RelayConsoleResource) =>
      [
        "relay",
        relayId,
        `${resource.kind}s`,
        resource.id,
        "console",
        resource.stream ?? null,
      ] as const,
    file: (relayId: string, instanceId: string, path: string) =>
      [
        "relay",
        relayId,
        "instances",
        instanceId,
        "files",
        "content",
        path,
      ] as const,
    recipe: (relayId: string, instanceId: string) =>
      ["relay", relayId, "instances", instanceId, "recipe"] as const,
    snapshot: ["relay", "snapshot"] as const,
    // One game server's page: its server and node, and its Relay.
    servers: ["relay", "server"] as const,
    server: (serverId: string) => ["relay", "server", serverId] as const,
    instances: ["relay", "instances"] as const,
    nodeReadings: ["relay", "node-readings"] as const,
    resources: (relayId: string) => ["relay", "resources", relayId] as const,
    webRoutes: (relayId: string, instanceId: string) =>
      ["web-routes", relayId, instanceId] as const,
    tree: (relayId: string, instanceId: string) =>
      ["relay", relayId, "instances", instanceId, "files", "tree"] as const,
  },
  schedules: {
    all: ["schedules"] as const,
    options: ["schedules", "options"] as const,
    // Kept apart from the schedules' own keys: refreshing them must not ask
    // every Relay for its volumes again.
    volumeOptions: ["schedule-volume-options"] as const,
  },
  relays: ["relays"] as const,
  relayProxy: (relayId: string) => ["relays", "proxy", relayId] as const,
  relayControlDial: (relayId: string) =>
    ["relays", "control-dial", relayId] as const,
  // Under the Relay's, so whatever refreshes those refreshes these.
  appVolumes: (relayId: string, appId: string) =>
    ["relays", "volumes", relayId, "app", appId] as const,
  relayVolumes: (relayId: string) => ["relays", "volumes", relayId] as const,
  relayDockerPolicy: (relayId: string) =>
    ["relays", "docker-policy", relayId] as const,
  relayDockerStorage: (relayId: string) =>
    ["relays", "docker-storage", relayId] as const,
  relayProxyModes: ["relays", "proxy-modes"] as const,
  // Beside each game server's own routes, so route changes refresh both.
  relayWebRoutes: (relayId: string) => ["web-routes", relayId] as const,
  relayHostFiles: (relayId: string) =>
    ["relays", "host-files", relayId] as const,
  tunnels: ["tailscale", "tunnels"] as const,
  kilnPlatform: {
    all: ["kiln-platform"] as const,
  },
  // The installation's settings, and where each Relay stands with them.
  kilnSettings: {
    all: ["kiln-settings"] as const,
    heartbeat: ["kiln-settings", "heartbeat"] as const,
    watch: ["kiln-settings", "watch"] as const,
    installationId: ["kiln-installation-id"] as const,
    rows: ["kiln-settings", "rows"] as const,
  },
  logDrain: {
    all: ["log-drain"] as const,
    apps: ["log-drain", "apps"] as const,
    relays: ["log-drain", "relays"] as const,
    state: ["log-drain", "state"] as const,
  },
  recoveryCode: ["recovery-code"] as const,
  // The eligibility and latest-release reads sit under the overview, so
  // invalidating it after updates reads them again too.
  updates: ["updates", "overview"] as const,
  updateEligibility: ["updates", "overview", "eligibility"] as const,
  latestReleases: ["updates", "overview", "latest-releases"] as const,
  updateIndicator: ["updates", "indicator"] as const,
  releaseHistory: ["updates", "release-history"] as const,
  relayRelease: (relayId: string, version: string) =>
    ["updates", "relay", relayId, version] as const,
  sharedValues: ["shared-values"] as const,
  instanceFavorites: ["instance-favorites"] as const,
  instanceTags: ["instance-tags"] as const,
  instanceTagEffects: ["instance-tags", "effects"] as const,
  icons: {
    index: ["icons", "index"] as const,
    details: ["icons", "details"] as const,
    detail: (key: string) => ["icons", "details", key] as const,
  },
  notifications: ["notifications"] as const,
  notificationPreferences: ["notification-preferences"] as const,
  uiPreferences: ["ui", "preferences"] as const,
}

export function schedulesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.schedules.all,
    queryFn: () => getSchedules(),
    refetchInterval: 15_000,
    refetchOnWindowFocus: "always",
    staleTime: 5_000,
  })
}

export function scheduleOptionsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.schedules.options,
    queryFn: () => getScheduleOptions(),
    staleTime: 30_000,
  })
}

/**
 * The volumes the schedule editor offers, as every Relay lists them. Asked
 * only while the editor is open, since it asks each Relay.
 */
export function scheduleVolumeOptionsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.schedules.volumeOptions,
    queryFn: () => getScheduleVolumeOptions(),
    retry: false,
    staleTime: 30_000,
  })
}

export function replaceRelaySnapshotInstance(
  snapshot: RelayFleetSnapshot | undefined,
  updated: RelayInstance & { relayId: string }
): RelayFleetSnapshot | undefined {
  return snapshot
    ? {
        ...snapshot,
        instances: snapshot.instances.map((instance) =>
          instance.id === updated.id && instance.relayId === updated.relayId
            ? mergeRelaySnapshotInstance(instance, updated)
            : instance
        ),
      }
    : snapshot
}

function mergeRelaySnapshotInstance(
  current: RelayFleetSnapshot["instances"][number],
  updated: RelayInstance & { relayId: string }
): RelayFleetSnapshot["instances"][number] {
  const endpointUnchanged =
    current.publicHost === updated.publicHost &&
    current.publicPort === updated.publicPort
  return {
    ...updated,
    connectAddress: endpointUnchanged
      ? current.connectAddress
      : updated.connectAddress,
    relayName: current.relayName,
    relayStatus: current.relayStatus,
  }
}

export const variableTableQueryOptions = queryOptions({
  queryKey: [...queryKeys.sharedValues, "table"] as const,
  queryFn: ({ signal }) => getVariableTable({ signal }),
})

export const variableScopesQueryOptions = queryOptions({
  queryKey: [...queryKeys.sharedValues, "scopes"] as const,
  queryFn: ({ signal }) => getVariableScopes({ signal }),
  staleTime: 30_000,
})

export function adminUsersQueryOptions(search: string) {
  return infiniteQueryOptions({
    queryKey: ["users", "list", search],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      listUsers({ data: { search, offset: pageParam, limit: 50 } }),
    getNextPageParam: (last) => last.nextCursor,
    // The realtime access topic invalidates the users prefix, so this list
    // stays fresh without a poll.
    placeholderData: keepPreviousData,
  })
}

// Both Access and Kiln Users open on this list.
export function preloadAdminUsers(queryClient: QueryClient) {
  return openWithInfiniteQuery(queryClient, adminUsersQueryOptions(""))
}

export function authStateQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.auth.state,
    queryFn: () => getAuthState(),
    staleTime: 30_000,
  })
}

export function backupRunsInfiniteQueryOptions(input: BackupRunsQuery) {
  const normalized = normalizeBackupRunsQuery(input)
  const { cursor: _, ...query } = normalized
  return infiniteQueryOptions({
    queryKey: queryKeys.backups.runs(query),
    queryFn: ({ client, pageParam, queryKey, signal }) => {
      // Whatever rereads the list starts here, at its first page.
      if (pageParam === null) outdateBackupRuns(client, queryKey)
      return getBackupRunsPage({
        data: { ...query, cursor: pageParam },
        signal,
      })
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    placeholderData: (previousData, previousQuery) => {
      const previousInput = previousQuery
        ? backupRunsInputFromQueryKey(previousQuery.queryKey)
        : null
      // Whole Apps have no target scope. Keep previous rows only within
      // the same App, never when crossing into or out of its results.
      return previousInput?.app?.appId === query.app?.appId &&
        previousInput?.app?.relayId === query.app?.relayId &&
        backupRunScopesEqual(previousInput?.scope, query.scope)
        ? previousData
        : undefined
    },
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  })
}

export const appDestinationsQuery = queryOptions({
  queryKey: ["app-destinations"],
  queryFn: () => getAppDestinations(),
  refetchOnWindowFocus: "always",
})

export function backupStorageQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.backups.storage,
    queryFn: () => getBackupStorage(),
    staleTime: 30_000,
  })
}

// How many people the Access page lists for a resource, with its owner.
// Keyed under the Access page's own queries, so access changes refresh it.
export function resourceUserCountQueryOptions(scope: {
  relayId: string
  resourceId: string
  resourceType: "database" | "instance" | "relay"
}) {
  return queryOptions({
    queryKey: [
      "resource-access",
      scope.relayId,
      scope.resourceType,
      scope.resourceId,
      "count",
    ] as const,
    queryFn: () => getResourceUserCount({ data: scope }),
    retry: false,
    staleTime: Infinity,
  })
}

// The workspace that owns a resource. Keyed under the Access page's own
// queries, so a transfer refreshes it. Not everyone who sees it is told when
// it's renamed, so it goes stale after a while too.
export function resourceOwnerQueryOptions(scope: {
  relayId: string
  resourceId: string
  resourceType: "database" | "instance" | "relay"
}) {
  return queryOptions({
    queryKey: [
      "resource-access",
      scope.relayId,
      scope.resourceType,
      scope.resourceId,
      "owner",
    ] as const,
    queryFn: () => getResourceOwner({ data: scope }),
    retry: false,
    staleTime: 30_000,
  })
}

// How many backups a target keeps, against its quantity limit. Backup and
// limit changes refresh it.
export function backupUsageQueryOptions(relayId: string, target: BackupTarget) {
  return queryOptions({
    queryKey: queryKeys.backups.usage(relayId, target),
    queryFn: () => getBackupUsage({ data: { relayId, target } }),
    retry: false,
    staleTime: Infinity,
  })
}

export function tagRetentionQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.backups.tagRetention,
    queryFn: () => getTagRetention(),
    staleTime: 5000,
  })
}

export function backupPolicyQueryOptions(
  relayId: string,
  target: BackupTarget
) {
  return queryOptions({
    queryKey: queryKeys.backups.policy(relayId, target),
    queryFn: () => getBackupPolicy({ data: { relayId, target } }),
    staleTime: 5_000,
  })
}

export function relayConnectionQueryOptions(queryClient: QueryClient) {
  return queryOptions({
    queryKey: queryKeys.relay.connection,
    queryFn: async () => {
      const connection = await getRelayConnectionState({
        headers: relayPollHeaders,
      })
      if (
        connection.status === "connected" ||
        connection.status === "unreachable"
      ) {
        // Each router owns one QueryClient per SSR request or browser session.
        // Prime that same client from the connection's canonical snapshot so
        // snapshot consumers do not make a second Relay request.
        const snapshot = reconcilePendingPowerSnapshot(connection.snapshot)
        return connectionWithCanonicalSnapshot(queryClient, {
          ...connection,
          snapshot,
        })
      }
      return connection
    },
    refetchInterval: (query) => {
      if (query.state.data?.status === "paused") return false
      return query.state.data?.status === "connected"
        ? false
        : disconnectedRelayPollDelayMs
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (query) => query.state.data?.status !== "connected",
    staleTime: connectedRelayPollDelayMs,
  })
}

export type RelayReachability = Awaited<ReturnType<typeof getRelayReachability>>

/**
 * Which visible Relays Hearth is connected to, for connection toasts.
 * Realtime Relay status events patch it; it polls only while one is away.
 */
export function relayReachabilityQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.relay.reachability,
    queryFn: (context) =>
      readRelayReachability(context, () =>
        getRelayReachability({
          headers: relayPollHeaders,
          signal: context.signal,
        })
      ),
    refetchInterval: (query) =>
      query.state.data?.some((relay) => relay.status === "unreachable")
        ? disconnectedRelayPollDelayMs
        : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (query) =>
      query.state.data?.some((relay) => relay.status === "unreachable") ?? true,
    staleTime: connectedRelayPollDelayMs,
  })
}

/**
 * Polled only while the overview map or a Relay node card is mounted and the
 * tab is visible.
 */
export type RelayNodeReading = Awaited<
  ReturnType<typeof getRelayNodeReadings>
>[number]

export function relayNodeReadingsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.relay.nodeReadings,
    queryFn: ({ signal }) => getRelayNodeReadings({ signal }),
    refetchInterval: connectedRelayPollDelayMs,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: connectedRelayPollDelayMs,
  })
}

/** The Relay's own usage, polled while its meters are mounted and visible. */
export function relayResourcesQueryOptions(relayId: string) {
  return queryOptions({
    queryKey: queryKeys.relay.resources(relayId),
    queryFn: ({ signal }) => getRelayResources({ data: { relayId }, signal }),
    refetchInterval: 2_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: 2_000,
  })
}

export function selectBackupRelays(
  snapshot: Awaited<ReturnType<typeof getRelaySnapshot>>
) {
  return snapshot.nodes.map(({ relayId, relayName }) => ({
    relayId,
    relayName,
  }))
}

export function relaySnapshotQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.relay.snapshot,
    queryFn: ({ client }) => fetchRelaySnapshot(client),
    refetchOnWindowFocus: false,
    staleTime: connectedRelayPollDelayMs,
  })
}

export async function fetchRelaySnapshot(
  queryClient: QueryClient
): Promise<RelayFleetSnapshot> {
  return snapshotWithCanonicalState(
    queryClient,
    reconcilePendingPowerSnapshot(await getRelaySnapshot())
  )
}

function snapshotWithCanonicalState(
  queryClient: QueryClient,
  fetched: RelayFleetSnapshot
): RelayFleetSnapshot {
  const connection = queryClient.getQueryData<RelayConnection>(
    queryKeys.relay.connection
  )
  const cached = queryClient.getQueryData<RelayFleetSnapshot>(
    queryKeys.relay.snapshot
  )
  // A connection poll can finish behind newer SSE deltas. Keep the live
  // snapshot canonical even while every Relay is unreachable; the stream
  // watchdog performs the authoritative recovery if SSE itself has stalled.
  const snapshot =
    (connection?.status === "connected" ||
      connection?.status === "unreachable") &&
    cached
      ? cached
      : fetched
  queryClient.setQueryData(queryKeys.relay.instances, snapshot.instances)
  return snapshot
}

function connectionWithCanonicalSnapshot(
  queryClient: QueryClient,
  connection: Extract<RelayConnection, { status: "connected" | "unreachable" }>
): Extract<RelayConnection, { status: "connected" | "unreachable" }> {
  const snapshot = snapshotWithCanonicalState(queryClient, connection.snapshot)
  queryClient.setQueryData(queryKeys.relay.snapshot, snapshot)
  return { ...connection, snapshot }
}

export function managedDatabaseDirectoryQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.databases.directory,
    queryFn: ({ signal }) => getManagedDatabaseDirectory({ signal }),
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  })
}

// A small set of known IDs can be resolved without shipping the fleet.
// Keep selections under the same prefix so every directory change reaches them.
export function serverDirectoryQueryOptions(ids?: string[]) {
  const selected = ids?.slice().sort()
  return queryOptions({
    queryKey: selected
      ? ([...queryKeys.servers.directory, selected] as const)
      : queryKeys.servers.directory,
    queryFn: ({ signal }) =>
      getInfraServerDirectory({ signal, data: selected }),
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  })
}

export function serverNavigationQueryOptions(input: ServerNavigationInput) {
  return queryOptions({
    queryKey: [
      ...queryKeys.servers.navigation,
      "serverId" in input ? input.serverId : null,
      "selectedServerId" in input ? input.selectedServerId : null,
    ],
    queryFn: ({ signal }) => getServerNavigation({ data: input, signal }),
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  })
}

export function appDirectoryQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.apps.directory,
    queryFn: ({ signal }) => getAppDirectory({ signal }),
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  })
}

// The workspace that owns the app, and who's in charge of it, outside "apps" so
// its changes don't refetch it. It goes stale after a while, like a resource's
// owner.
export function appOwnerQueryOptions(relayId: string, appId: string) {
  return queryOptions({
    queryKey: ["app-owner", relayId, appId] as const,
    queryFn: () => getAppOwner({ data: { appId, relayId } }),
    retry: false,
    staleTime: 30_000,
  })
}

export function appConfigQueryOptions(relayId: string, appId: string) {
  return queryOptions({
    queryKey: queryKeys.apps.config(relayId, appId),
    queryFn: () => getAppConfig({ data: { appId, relayId } }),
    staleTime: 30_000,
  })
}

/** The answers of its Brick an App can change while it follows it. */
export function appBrickSettingsQueryOptions(relayId: string, appId: string) {
  return queryOptions({
    queryKey: queryKeys.apps.brickSettings(relayId, appId),
    queryFn: () => getAppBrickSettings({ data: { appId, relayId } }),
    staleTime: 30_000,
  })
}

export function managedDatabaseCredentialQueryOptions(
  relayId: string,
  databaseId: string
) {
  return queryOptions({
    queryKey: queryKeys.databases.credential(relayId, databaseId),
    queryFn: () =>
      getManagedDatabaseCredential({ data: { databaseId, relayId } }),
    staleTime: Infinity,
  })
}

// Docker walks the volume to measure it, so this is read only while the Info
// page shows it, and not refetched often.
export function managedDatabaseContainerQueryOptions(
  relayId: string,
  databaseId: string
) {
  return queryOptions({
    queryKey: queryKeys.databases.container(relayId, databaseId),
    queryFn: () =>
      getManagedDatabaseContainer({ data: { databaseId, relayId } }),
    retry: false,
    staleTime: 5 * 60_000,
  })
}

// What the node can still give an instance, for its limits; null for those
// who can't see the node. Its own key, as it asks the Relay for every
// instance's limits, so list refreshes shouldn't repeat it.
export function resourceLimitsCapacityQueryOptions(
  relayId: string,
  kind: ResourceKind,
  id: string
) {
  return queryOptions({
    queryKey: ["resource-limits-capacity", relayId, kind, id] as const,
    queryFn: () => getResourceLimitsCapacity({ data: { id, kind, relayId } }),
    retry: false,
    staleTime: 30_000,
  })
}

export function accessCapabilitiesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.access.capabilities,
    queryFn: () => getAccessCapabilities(),
    staleTime: 30_000,
  })
}

/**
 * One page of Activity. The server reads only so far back at a time for what
 * it's asked for; a page that found nothing yet goes on from there, so a list
 * never looks empty before all of it was read. A Relay that didn't answer for
 * part of that is missing from the page.
 */
export async function readActivityPage(
  filters: ActivityFilters,
  cursor: string | null,
  signal?: AbortSignal
): Promise<ActivityPage> {
  let read: ActivityPage | undefined
  while (true) {
    const page = await getActivityPage({
      data: { ...filters, cursor },
      ...(signal ? { signal } : {}),
    })
    read = read ? joinActivityPages(read, page) : page
    if (read.items.length > 0 || read.nextCursor === null) return read
    cursor = read.nextCursor
  }
}

// Kept current by `refreshActivity`, which reads only what's new: a refetch
// would read every page someone has scrolled through again.
export function activityInfiniteQueryOptions(filters: ActivityFilters) {
  const query = normalizeActivityFilters(filters)
  return infiniteQueryOptions({
    queryKey: queryKeys.activity.page(query),
    queryFn: ({ pageParam, signal }) =>
      readActivityPage(query, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    placeholderData: keepPreviousData,
    // New events shift every row, so comparing by position would make each a
    // new object. A refresh compares them by ID.
    structuralSharing: false,
    // Going back to a list, as when a search is cleared, is no refetch either.
    staleTime: "static",
  })
}

/** Who Activity can be narrowed to, for what happened in a range. */
export function activityPeopleQueryOptions({ from, to }: ActivityRange) {
  const range = { ...(from ? { from } : {}), ...(to ? { to } : {}) }
  return queryOptions({
    queryKey: queryKeys.activity.people(range),
    queryFn: () => getActivityPeople({ data: range }),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  })
}

export function invitationPreviewQueryOptions(reference: InvitationReference) {
  return queryOptions({
    queryKey: queryKeys.access.invitation(
      "token" in reference
        ? reference.token
        : `${reference.id}:${reference.key}`
    ),
    queryFn: () => getInvitationPreview({ data: reference }),
    staleTime: 30_000,
  })
}

export function iconIndexQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.icons.index,
    queryFn: () => getIconIndex(),
    staleTime: Infinity,
  })
}

export function iconDetailsQueryOptions(subject: IconSubject) {
  return queryOptions({
    queryKey: queryKeys.icons.detail(iconSubjectKey(subject)),
    queryFn: () => getIconDetails({ data: { subject } }),
    staleTime: 30_000,
  })
}

export const tagsQuery = queryOptions({
  queryKey: queryKeys.instanceTags,
  queryFn: ({ signal }) => getTags({ signal }),
  staleTime: 5_000,
})

export function instanceFavoritesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.instanceFavorites,
    queryFn: () => getInstanceFavorites(),
    staleTime: Infinity,
  })
}

const setInstanceFavoriteMutationKey = ["instance-favorites", "set"] as const

function withInstanceFavorite(
  favorites: ReadonlyArray<InstanceFavorite>,
  favorite: InstanceFavorite,
  starred: boolean
): Array<InstanceFavorite> {
  const key = instanceFavoriteKey(favorite)
  const rest = favorites.filter(
    (candidate) => instanceFavoriteKey(candidate) !== key
  )
  return starred ? [...rest, favorite] : rest
}

export function setInstanceFavoriteMutationOptions(
  queryClient: QueryClient,
  onFailure: (error: Error) => void
) {
  const { queryKey } = instanceFavoritesQueryOptions()
  return mutationOptions({
    mutationKey: setInstanceFavoriteMutationKey,
    mutationFn: (input: { favorite: InstanceFavorite; starred: boolean }) =>
      setInstanceFavorite({ data: input }),
    onMutate: async ({ favorite, starred }) => {
      await queryClient.cancelQueries({ queryKey })
      const key = instanceFavoriteKey(favorite)
      const wasStarred =
        queryClient
          .getQueryData(queryKey)
          ?.some((candidate) => instanceFavoriteKey(candidate) === key) ?? false
      queryClient.setQueryData(queryKey, (current = []) =>
        withInstanceFavorite(current, favorite, starred)
      )
      return { wasStarred }
    },
    onError: (error, { favorite }, context) => {
      // Undo only this favorite; other toggles may have landed meanwhile.
      if (context) {
        queryClient.setQueryData(queryKey, (current = []) =>
          withInstanceFavorite(current, favorite, context.wasStarred)
        )
      }
      onFailure(error)
    },
    onSettled: async () => {
      // Reconcile once the last overlapping toggle settles, so an earlier
      // refetch can't overwrite a later optimistic change.
      const pending = queryClient.isMutating({
        mutationKey: setInstanceFavoriteMutationKey,
      })
      if (pending === 1) await queryClient.invalidateQueries({ queryKey })
    },
  })
}

export function uiPreferencesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.uiPreferences,
    queryFn: () => getUiPreferences(),
    staleTime: Infinity,
  })
}

export function relaysQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.relays,
    queryFn: () => getRelays(),
    staleTime: Infinity,
  })
}

/** Which readable Relays run which proxy, read from Hearth's connections. */
export function relayProxyModesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.relayProxyModes,
    queryFn: () => getRelayProxyModes(),
    staleTime: 30_000,
  })
}

/** The web routes a Relay's proxy serves, with the resource each reaches. */
export function relayWebRoutesQueryOptions(relayId: string) {
  return queryOptions({
    queryKey: queryKeys.relayWebRoutes(relayId),
    queryFn: () => getRelayWebRoutes({ data: { id: relayId } }),
    retry: false,
    staleTime: 15_000,
  })
}

// Sizes are Docker's last measure, taken in the background; changes
// refresh the list through the `relay-volumes` topic.
// An App's backup settings: what's backed up and what isn't. Checked often while
// a backup of it runs.
export function appBackupsQueryOptions(relayId: string, appId: string) {
  return queryOptions({
    queryFn: () => getAppBackups({ data: { appId, relayId } }),
    queryKey: queryKeys.backups.app(relayId, appId),
    refetchInterval: (query) =>
      query.state.data?.targets.some(
        (target) =>
          target.latest?.taskStatus === "queued" ||
          target.latest?.taskStatus === "running" ||
          target.restore?.taskStatus === "queued" ||
          target.restore?.taskStatus === "running"
      )
        ? 3_000
        : false,
    staleTime: 15_000,
  })
}

// Restores whose swap didn't finish, each fencing its volume until someone
// finishes or abandons it.
export function unfinishedRestoresQueryOptions() {
  return queryOptions({
    queryFn: () => getUnfinishedRestores(),
    queryKey: queryKeys.backups.unfinished,
    staleTime: 30_000,
  })
}

// What one App owns or uses, which takes only reading that App.
export function appVolumesQueryOptions(relayId: string, appId: string) {
  return queryOptions({
    queryFn: () => getAppVolumes({ data: { appId, relayId } }),
    queryKey: queryKeys.appVolumes(relayId, appId),
    refetchInterval: (query) =>
      query.state.data?.measuring
        ? 2_000
        : query.state.data?.referencesKnown === false
          ? 10_000
          : false,
    retry: false,
    staleTime: 30_000,
  })
}

export function relayVolumesQueryOptions(relayId: string) {
  return queryOptions({
    queryFn: () => getRelayVolumes({ data: { relayId } }),
    queryKey: queryKeys.relayVolumes(relayId),
    // Docker measures sizes in the background, and other Hearths send which
    // volumes their Apps name; check back until both are done.
    refetchInterval: (query) =>
      query.state.data?.measuring
        ? 2_000
        : query.state.data?.protection.ready === false
          ? 10_000
          : false,
    retry: false,
    staleTime: 30_000,
  })
}

// Docker counts every image's layers for these figures, so they're read
// when someone opens the Relay's Info page and after a cleanup.
export function relayDockerStorageQueryOptions(relayId: string) {
  return queryOptions({
    queryFn: () => getRelayDockerStorage({ data: { relayId } }),
    queryKey: queryKeys.relayDockerStorage(relayId),
    // While a cleanup runs in the background the Relay answers from the
    // figures it last counted, so checking for its end is cheap.
    refetchInterval: (query) => (query.state.data?.cleaning ? 3_000 : false),
    retry: false,
    staleTime: 60_000,
  })
}

// Which side opened the Relay's control connection. It changes only when
// the connection does, so it's read now and then while someone looks.
export function relayControlDialQueryOptions(relayId: string) {
  return queryOptions({
    queryFn: () => getRelayConnection({ data: { id: relayId } }),
    queryKey: queryKeys.relayControlDial(relayId),
    // Reachability is pushed. Sample the ping and route diagnostics while visible.
    refetchInterval: 10_000,
    staleTime: 10_000,
  })
}

export function relayProxyQueryOptions(relayId: string) {
  return queryOptions({
    queryFn: () => getRelayProxy({ data: { id: relayId } }),
    queryKey: queryKeys.relayProxy(relayId),
    retry: false,
    staleTime: 10_000,
  })
}

// The paths only move if the Relay's data or proxy mode does, so they're read
// rarely; a proxy change refreshes them, and keying by the Relay's version
// reads them again after it updates.
export function relayHostFilesQueryOptions(
  relayId: string,
  version: string | null
) {
  return queryOptions({
    queryFn: () => getRelayHostFiles({ data: { id: relayId } }),
    queryKey: [...queryKeys.relayHostFiles(relayId), version] as const,
    retry: false,
    staleTime: 5 * 60_000,
  })
}

// Kiln's own services, for its pages. Polled while one is open, since
// a restart or repair changes them over the next minute.
export function kilnPlatformQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.kilnPlatform.all,
    queryFn: () => getKilnPlatform(),
    refetchInterval: 10_000,
    retry: false,
    staleTime: 5_000,
  })
}

/**
 * Kiln's settings, one row each, as the installation's settings table and
 * the Relays' answers have them. Read again whenever Hearth says one
 * changed, so a row someone else saved shows at once.
 */
export function kilnSettingsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.kilnSettings.rows,
    queryFn: () => getKilnSettings(),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  })
}

/**
 * How the heartbeat is getting there. Hearth says when that changes; it's
 * read again meanwhile for when the last one was sent.
 */
export function kilnHeartbeatQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.kilnSettings.heartbeat,
    queryFn: () => getKilnHeartbeat(),
    refetchInterval: 60_000,
    staleTime: 30_000,
  })
}

/** How Kiln looks to the Relays that watch it, asked of them while shown. */
export function kilnWatchQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.kilnSettings.watch,
    queryFn: () => getKilnWatch(),
    refetchInterval: 15_000,
    retry: false,
    staleTime: 5_000,
  })
}

/** This installation's ID, which never changes while Hearth runs. */
export function kilnInstallationIdQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.kilnSettings.installationId,
    queryFn: () => getKilnInstallationId(),
    staleTime: Infinity,
  })
}

/** Where the installation's logs go. Read again when Hearth says it changed. */
export function logDrainQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.logDrain.state,
    queryFn: () => getLogDrain(),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  })
}

/** How each Relay's logs are getting there, asked of them while it's shown. */
export function logDrainRelaysQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.logDrain.relays,
    queryFn: () => getLogDrainRelays(),
    refetchInterval: 5_000,
    retry: false,
    staleTime: 3_000,
  })
}

/** The Apps the drain could be. */
export function logDrainAppsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.logDrain.apps,
    queryFn: () => getLogDrainApps(),
    staleTime: 10_000,
  })
}

/**
 * Whether Kiln's recovery code was saved. Platform administrators only. It
 * changes only when someone saves it, which invalidates it.
 */
export function recoveryCodeStatusQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.recoveryCode,
    queryFn: () => getRecoveryCodeStatus(),
    retry: false,
    staleTime: 5 * 60_000,
  })
}

export function tunnelRootQueryOptions(id: string) {
  return queryOptions({
    queryKey: ["tunnel-root", id],
    queryFn: () => getTunnelRoot({ data: id }),
    retry: false,
    staleTime: 10_000,
  })
}

export function tunnelsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.tunnels,
    queryFn: () => getTunnels(),
    retry: false,
    staleTime: 10_000,
  })
}

// Everything the Updates dialog shows at once, from what Hearth already
// knows. Whether each target can update is `updateEligibilityQueryOptions`,
// and asking GitHub for newer releases is `latestReleasesQueryOptions`.
export function updateOverviewQueryOptions() {
  return queryOptions({
    ...systemUpdateOverviewRefetchPolicy,
    queryKey: queryKeys.updates,
    queryFn: () => traceUpdaterWork("overview", () => getUpdateOverview()),
    staleTime: 30_000,
  })
}

// Whether anything this person can update is behind or updating, for the
// sidebar's update button; it reads only what Hearth has. The realtime
// stream's `updates` topic keeps it current in every tab, and a slow poll
// catches what it doesn't announce, like a withdrawn release. It sits
// outside the overview's key, which an update in this tab holds still.
export function updateIndicatorQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.updateIndicator,
    queryFn: () => getUpdateIndicator(),
    refetchInterval: 5 * 60_000,
    staleTime: 5 * 60_000,
  })
}

// Asks each Relay whether its target can update. Hearth answers for those
// that reply within a second and marks the rest pending; asking again
// joins their inspections, so a slow Relay holds back only its own row.
export function updateEligibilityQueryOptions() {
  return queryOptions({
    ...systemUpdateOverviewRefetchPolicy,
    queryKey: queryKeys.updateEligibility,
    queryFn: () =>
      traceUpdaterWork("eligibility", () => getUpdateEligibility()),
    // Not after a failed read: the dialog's Retry asks again.
    refetchInterval: (query) =>
      query.state.status !== "error" &&
      query.state.data &&
      eligibilityPending(query.state.data)
        ? 100
        : false,
    retry: false,
    staleTime: 30_000,
  })
}

export function eligibilityPending(eligibility: UpdateEligibility): boolean {
  return (
    eligibility.hearthPending ||
    eligibility.relays.some((relay) => relay.pending)
  )
}

// Hearth asks GitHub at most every five minutes however often this is read,
// so reading it more often only repeats Hearth's answer.
export function latestReleasesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.latestReleases,
    queryFn: () => traceUpdaterWork("releases", () => getLatestKilnReleases()),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 5 * 60_000,
  })
}

// Keyed by the version the Relay runs, so an update refreshes it.
export function relayReleaseQueryOptions(relayId: string, version: string) {
  return queryOptions({
    queryKey: queryKeys.relayRelease(relayId, version),
    queryFn: ({ signal }) => getRelayRelease({ data: { relayId }, signal }),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 10 * 60_000,
  })
}

export function releaseHistoryInfiniteQueryOptions() {
  return infiniteQueryOptions({
    queryKey: queryKeys.releaseHistory,
    initialPageParam: null as ReleaseHistoryCursor | null,
    queryFn: ({ pageParam, signal }) =>
      getReleaseHistory({ data: { cursor: pageParam }, signal }),
    getNextPageParam: (page) => page.nextCursor,
    // Releases rarely change once published; new ones arrive with the
    // overview, which refreshes this list. Pages stay cached between visits,
    // so reopening the changelog shows them at once while they refresh.
    gcTime: 30 * 60_000,
    refetchOnWindowFocus: false,
    staleTime: 5 * 60_000,
  })
}

/** The Bricks a database can be created from. */
/** The Bricks a tunnel can be made from: Kiln's own tunnel Bricks. */
export function tunnelBricksQueryOptions() {
  return queryOptions({
    queryKey: ["bricks", "tunnels"] as const,
    queryFn: () => getTunnelBricks(),
    staleTime: 5 * 60_000,
  })
}

export function databaseBricksQueryOptions() {
  return queryOptions({
    queryKey: ["bricks", "databases"] as const,
    queryFn: () => getDatabaseBricks(),
    staleTime: 5 * 60_000,
  })
}

/** The group an instance is in, or null. */
export function instanceGroupQueryOptions(member: {
  instanceId: string
  kind: ResourceKind
  relayId: string
}) {
  return queryOptions({
    queryKey: queryKeys.instanceGroups.of(
      member.kind,
      member.relayId,
      member.instanceId
    ),
    queryFn: () => getInstanceGroup({ data: member }),
    staleTime: 60_000,
  })
}

/** One group by its ID, as this person may see it, for its page. */
export function instanceGroupByIdQueryOptions(groupId: string) {
  return queryOptions({
    queryKey: queryKeys.instanceGroups.group(groupId),
    queryFn: () => getInstanceGroupById({ data: { groupId } }),
    staleTime: 30_000,
  })
}

/** Every group, each with the members this person may see. */
export function instanceGroupsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.instanceGroups.list,
    queryFn: () => getInstanceGroups(),
    staleTime: 60_000,
  })
}

/** The Bricks an App can be installed from. */
export function appBricksQueryOptions() {
  return queryOptions({
    queryKey: ["bricks", "apps"] as const,
    queryFn: () => getAppBricks(),
    staleTime: 5 * 60_000,
  })
}

export function brickCatalogQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.bricks,
    queryFn: () => getBrickCatalog(),
  })
}

export function brickIconPresentationsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.brickIcons,
    queryFn: () => getBrickIconPresentations(),
    staleTime: 5 * 60_000,
  })
}

export function brickCatalogsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.brickCatalogs.all,
    queryFn: () => listBrickCatalogs(),
  })
}

export function brickCatalogDetailsQueryOptions(catalogId: string) {
  return queryOptions({
    queryKey: queryKeys.brickCatalogs.detail(catalogId),
    queryFn: () => getBrickCatalogDetails({ data: { catalogId } }),
  })
}

export function brickVersionsQueryOptions(type: string, variant: string) {
  return queryOptions({
    queryKey: queryKeys.brickVersions(type, variant),
    queryFn: () => getBrickVersions({ data: { type, variant } }),
    staleTime: 30 * 60 * 1000,
  })
}

export function routeDomainSuffixesQueryOptions() {
  return queryOptions({
    queryKey: [...queryKeys.domains.settings, "route-suffixes"] as const,
    queryFn: ({ signal }) => getRouteDomainSuffixes({ signal }),
  })
}

export function domainSettingsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.domains.settings,
    queryFn: () => getDomainSettings(),
  })
}

/**
 * Web route hostnames on no connected domain, read from the Relays. Under
 * the settings key, so whatever refreshes the page refreshes these too.
 */
export function manualWebHostnamesQueryOptions() {
  return queryOptions({
    queryKey: [...queryKeys.domains.settings, "manual"] as const,
    queryFn: () => getManualWebHostnames(),
    retry: false,
    staleTime: 30_000,
  })
}

export function githubSyncOverviewQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.github.overview,
    queryFn: () => getGitHubSyncOverview(),
  })
}

export function githubSyncRunsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.github.runs,
    queryFn: () => getGitHubSyncRuns(),
  })
}

export function appDeploymentsQueryOptions(scope: {
  appId?: string
  relayId?: string
}) {
  return infiniteQueryOptions({
    queryKey: queryKeys.appDeployments.list(scope),
    queryFn: ({ pageParam }) =>
      getAppDeployments({
        data: { ...scope, ...(pageParam && { before: pageParam }) },
      }),
    initialPageParam: null as { id: string; startedAt: string } | null,
    getNextPageParam: (page) => page.nextCursor,
  })
}

// Which apps have a deploy waiting its turn or running, as Hearth has it.
export function appDeployStatesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.appDeployments.states,
    queryFn: () => getAppDeployStates(),
  })
}

export function appDeploymentSummaryQueryOptions(
  relayId: string,
  appId: string
) {
  return queryOptions({
    queryKey: queryKeys.appDeployments.summary(relayId, appId),
    queryFn: () => getAppDeploymentSummary({ data: { appId, relayId } }),
  })
}

// The file a GitHub app deploys, as its branch has it now.
export function appGitHubSourceFileQueryOptions(
  relayId: string,
  appId: string,
  source: { branch: string; path: string }
) {
  return queryOptions({
    queryKey: queryKeys.appGitHubSourceFile(
      relayId,
      appId,
      source.branch,
      source.path
    ),
    queryFn: () => getAppGitHubSourceFile({ data: { appId, relayId } }),
    staleTime: 60_000,
  })
}

/** An instance whose deployments are listed or read. */
export interface DeploymentInstance {
  id: string
  kind: ResourceKind | "gateway"
}

/** Any kind of instance's deployment log, from its Relay. */
export function deploymentLogQueryOptions(
  instance: DeploymentInstance,
  deploymentId: string
) {
  return queryOptions({
    queryKey: queryKeys.appDeployments.log(instance, deploymentId),
    queryFn: () =>
      getDeploymentLog({
        data: {
          deploymentId,
          instance: { id: instance.id, kind: instance.kind },
        },
      }),
    retry: false,
    // A finished log never changes; one that couldn't be read may come back.
    staleTime: (query) =>
      query.state.data?.log?.deployment.finishedAt ? Infinity : 0,
  })
}

/** One App's or game server's deployments, one Relay's, or all. */
export interface DeploymentsScope {
  instance?: DeploymentInstance
  relayId?: string
}

export function deploymentsQueryOptions(scope: DeploymentsScope) {
  return infiniteQueryOptions({
    queryKey: queryKeys.appDeployments.all(scope),
    queryFn: ({ pageParam }) =>
      getDeployments({
        data: { ...scope, ...(pageParam && { before: pageParam }) },
      }),
    initialPageParam: null as { id: string; startedAt: string } | null,
    getNextPageParam: (page) => page.nextCursor,
  })
}

export function githubSourcesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.github.sources,
    queryFn: () => getGitHubSources(),
  })
}

/** The saved registry logins the viewer may use or manage. */
export function registryLoginsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.registryLogins.list,
    queryFn: ({ signal }) => getRegistryLogins({ signal }),
    staleTime: 30_000,
  })
}

/** The registry logins an App uses, for those who manage it. */
export function appRegistryLoginsQueryOptions(relayId: string, appId: string) {
  return queryOptions({
    queryKey: queryKeys.registryLogins.app(relayId, appId),
    queryFn: ({ signal }) =>
      getAppRegistryLogins({ data: { appId, relayId }, signal }),
  })
}

export function githubSourceRepositoryCountQueryOptions(connectionId: string) {
  return queryOptions({
    queryKey: queryKeys.github.repositoryCount(connectionId),
    queryFn: () =>
      getGitHubSourceRepositoryCount({ data: { id: connectionId } }),
    retry: false,
    staleTime: 60_000,
  })
}

// What a connection can reach on GitHub changes rarely; a minute keeps the
// sync dialog's pickers from refetching as it reopens.
export function githubRepositoriesQueryOptions(connectionId: string) {
  return queryOptions({
    queryKey: queryKeys.github.repositories(connectionId),
    queryFn: () => listGitHubRepositories({ data: { connectionId } }),
    retry: false,
    staleTime: 60_000,
  })
}

export function githubBranchesQueryOptions(
  connectionId: string,
  repository: string
) {
  return queryOptions({
    queryKey: queryKeys.github.branches(connectionId, repository),
    queryFn: () => listGitHubBranches({ data: { connectionId, repository } }),
    retry: false,
    staleTime: 60_000,
  })
}

export function githubFoldersQueryOptions(
  connectionId: string,
  repository: string,
  branch: string
) {
  return queryOptions({
    queryKey: queryKeys.github.folders(connectionId, repository, branch),
    queryFn: () =>
      listGitHubFolders({ data: { branch, connectionId, repository } }),
    retry: false,
    staleTime: 60_000,
  })
}

// The Kiln file at the top of a repository's branch, null when it has none.
// Read from GitHub, so once for a branch rather than as its form changes.
export function repositoryKilnFileQueryOptions({
  branch,
  connectionId,
  repository,
}: {
  branch: string
  connectionId: string
  repository: string
}) {
  return queryOptions({
    queryKey: queryKeys.kilnFile.repository(connectionId, repository, branch),
    queryFn: () =>
      getRepositoryKilnFile({ data: { branch, connectionId, repository } }),
    retry: false,
    staleTime: 30_000,
  })
}

// Fixed for the life of the page: the address comes from Hearth's
// configuration and the edge from the request path.
export function hearthEdgeQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.hearthEdge,
    queryFn: () => getHearthEdge(),
    staleTime: Infinity,
  })
}

/**
 * The DNS records Kiln keeps for a game server's or app's web routes, and
 * which of them still wait on a certificate.
 */
export function resourceWebHostnamesQueryOptions(
  relayId: string,
  resourceType: ResourceType,
  resourceId: string
) {
  return queryOptions({
    queryKey: queryKeys.domains.hostnames(relayId, resourceType, resourceId),
    queryFn: () =>
      getResourceWebHostnames({
        data:
          resourceType === "app"
            ? { relayId, resourceId, resourceType }
            : resourceType === "database"
              ? { relayId, resourceId, resourceType }
              : { relayId, resourceId, resourceType },
      }),
    retry: false,
    staleTime: 10_000,
  })
}

export function instanceDomainQueryOptions(
  relayId: string,
  instanceId: string
) {
  return queryOptions({
    queryKey: queryKeys.domains.instance(relayId, instanceId),
    queryFn: () => getInstanceDomain({ data: { instanceId, relayId } }),
    retry: false,
    staleTime: 10_000,
  })
}

export function instanceStartupQueryOptions(
  relayId: string,
  instanceId: string
) {
  return queryOptions({
    queryKey: ["relay", relayId, "instances", instanceId, "startup"] as const,
    queryFn: () => getInstanceStartup({ data: { instanceId, relayId } }),
    staleTime: 15_000,
  })
}

export function instanceRecipeQueryOptions(
  relayId: string,
  instanceId: string
) {
  return queryOptions({
    queryKey: queryKeys.relay.recipe(relayId, instanceId),
    queryFn: () => getInstanceRecipe({ data: { instanceId, relayId } }),
    staleTime: 30_000,
  })
}

export function relayTreeQueryOptions(relayId: string, instanceId: string) {
  return queryOptions({
    queryKey: queryKeys.relay.tree(relayId, instanceId),
    queryFn: () => getRelayTree({ data: { instanceId, relayId } }),
    staleTime: 15_000,
  })
}

export function relayDirectoryQueryOptions(
  relayId: string,
  instanceId: string,
  directory = ""
) {
  const path = directory.replace(/^\/+|\/+$/gu, "")
  return infiniteQueryOptions({
    queryKey: [
      ...queryKeys.relay.tree(relayId, instanceId),
      "directory",
      path ? `${path}/` : "",
    ] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      traceFileWork(
        "directory",
        {
          attributes: {
            "kiln.files.continued": pageParam !== undefined,
            "kiln.files.depth": path ? path.split("/").length : 0,
          },
          signal,
          describe: (page) => ({
            "kiln.files.entries": page.entries.length,
            "kiln.files.has_more": page.cursor !== null,
          }),
        },
        () =>
          getRelayDirectoryPage({
            data: { instanceId, path, relayId, cursor: pageParam },
            signal,
          })
      ),
    getNextPageParam: (page) => page.cursor ?? undefined,
    retry: 3,
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 2_000),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: 15_000,
  })
}

export function relayRootDirectoryQueryOptions(
  relayId: string,
  instanceId: string
) {
  return relayDirectoryQueryOptions(relayId, instanceId)
}

export function relayFileQueryOptions(
  relayId: string,
  instanceId: string,
  path: string
) {
  return queryOptions({
    queryKey: queryKeys.relay.file(relayId, instanceId, path),
    queryFn: ({ signal }) =>
      traceFileWork(
        "file",
        {
          signal,
          describe: (file) => ({
            "kiln.files.bytes": file.size,
            "kiln.files.encoding": file.encoding,
          }),
        },
        () => getRelayFile({ data: { instanceId, path, relayId }, signal })
      ),
    staleTime: 15_000,
  })
}

/**
 * Whether to read a file alongside its entry rather than after it, saving a
 * round trip. The entry still decides what the path is; this skips paths the
 * read would fail on or go unused for: directories and files a viewer reads
 * its own way.
 */
export function readsFileWithEntry(
  path: string,
  kind: RelayFileEntry["kind"] | undefined
) {
  if (!path || path.endsWith("/")) return false
  if (!fileViewerReadsText(fileViewerKind(path))) return false
  if (kind) return kind === "file"
  // An unlisted path, as on a direct load: a name with an extension is
  // almost always a file.
  const name = path.slice(path.lastIndexOf("/") + 1)
  return name.lastIndexOf(".") > 0
}

export function relayFileEntryQueryOptions(
  relayId: string,
  instanceId: string,
  path: string
) {
  return queryOptions({
    queryKey: [...queryKeys.relay.file(relayId, instanceId, path), "stat"],
    queryFn: ({ signal }) =>
      traceFileWork("entry", { signal }, () =>
        getRelayFileEntry({ data: { instanceId, path, relayId }, signal })
      ),
    retry: false,
    staleTime: 15_000,
  })
}

/** An instance's web routes, whatever kind it is. */
export const webRoutesQueryOptions = (resource: {
  relayId: string
  resourceId: string
  resourceType: "app" | "instance"
}) =>
  queryOptions({
    queryKey: queryKeys.relay.webRoutes(resource.relayId, resource.resourceId),
    queryFn: () => getWebRoutes({ data: resource }),
    staleTime: 10_000,
  })

export function relayFileActivityQueryOptions(
  relayId: string,
  instanceId: string
) {
  return queryOptions({
    queryKey: queryKeys.fileActivity(relayId, instanceId),
    queryFn: ({ signal }) =>
      traceFileWork("activity", { signal }, () =>
        getRelayFileActivity({ data: { instanceId, relayId }, signal })
      ),
    staleTime: 15_000,
  })
}

// Checks go by every minute, and only a change of state wakes the page.
const uptimeRefreshMs = 60_000

/** How reachable each App and Relay this person can see is. */
export function uptimeQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.uptime.list,
    queryFn: () => getUptime({ data: {} }),
    refetchInterval: uptimeRefreshMs,
    staleTime: uptimeRefreshMs,
  })
}

/** How the signed-in person wants the Apps they own checked. */
export function uptimePreferencesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.uptime.preferences,
    queryFn: () => getUptimePreferences(),
    staleTime: Infinity,
  })
}

/** How reachable one App is, or null when it isn't checked. */
export function appUptimeQueryOptions(appId: string) {
  return queryOptions({
    queryKey: queryKeys.uptime.instance(appId),
    queryFn: async () =>
      (await getUptime({ data: { instanceId: appId } })).apps[0] ?? null,
    refetchInterval: uptimeRefreshMs,
    staleTime: uptimeRefreshMs,
  })
}

/** How reachable one Relay is, or null for someone who can't see it. */
export function relayUptimeQueryOptions(relayId: string) {
  return queryOptions({
    queryKey: queryKeys.uptime.instance(relayId),
    queryFn: async () =>
      (await getUptime({ data: { instanceId: relayId } })).relays[0] ?? null,
    refetchInterval: uptimeRefreshMs,
    staleTime: uptimeRefreshMs,
  })
}

/** What was wrong and is over, newest first. */
export function resolvedAlertsQueryOptions(scope: AlertScope | undefined) {
  return infiniteQueryOptions({
    queryKey: queryKeys.alerts.resolved(scope),
    queryFn: ({ pageParam }) =>
      getAlerts({ data: { before: pageParam, scope, state: "resolved" } }),
    getNextPageParam: (page) => {
      const last = page.length < alertPageSize ? undefined : page.at(-1)
      return last && { alertId: last.alertId, openedAt: last.openedAt }
    },
    initialPageParam: undefined as
      { alertId: string; openedAt: number } | undefined,
    staleTime: Infinity,
  })
}

/** Where alerts are sent for everyone, for those who run Kiln. */
export function alertChannelsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.alertChannels,
    queryFn: () => getAlertChannels(),
    staleTime: Infinity,
  })
}

/** The viewer's workspaces, and those they're invited to. */
export function myWorkspacesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.workspaces.mine,
    queryFn: () => getMyWorkspaces(),
    staleTime: Infinity,
  })
}

/** Every workspace, for those who run Kiln. */
export function workspaceDirectoryQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.workspaces.directory,
    queryFn: () => getWorkspaceDirectory(),
    staleTime: Infinity,
  })
}

/** One workspace, for whoever is in it or runs Kiln. */
export function workspaceQueryOptions(id: string) {
  return queryOptions({
    queryKey: queryKeys.workspaces.detail(id),
    queryFn: () => getWorkspace({ data: { workspaceId: id } }),
    staleTime: Infinity,
  })
}

/** The workspaces the viewer may add a Relay to. */
export function relayWorkspacesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.workspaces.forRelays,
    queryFn: () => getRelayWorkspaces(),
    staleTime: Infinity,
  })
}

/** Everything wrong now that this person can see. */
export function openAlertsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.alerts.open,
    queryFn: () => getAlerts({ data: { state: "open" } }),
    staleTime: Infinity,
  })
}

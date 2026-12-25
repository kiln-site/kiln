import type {
  InfiniteData,
  Query,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query"

import { recoverPromise } from "@/effect/promise"
import type {
  HearthRealtimeScope,
  HearthRealtimeTopic,
} from "@/lib/hearth-realtime-topics"
import { instanceInventoryScope } from "@/lib/instance-inventory"
import { browserAccountsQueryKey } from "@/lib/browser-accounts"
import { queryKeys } from "@/lib/query-options"
import { refreshActivity } from "@/lib/activity-cache"
import {
  backupRunsInputFromQueryKey,
  targetedBackupChangeLimit,
  type BackupRunsPage,
} from "@/lib/backup-runs"
import {
  patchBackupRunsData,
  rereadBackupRuns,
  rereadShownBackupRuns,
} from "@/lib/backup-runs-cache"
import { askForBackupRuns } from "@/lib/pending-backup-runs"
import { getBackupRunForQuery } from "@/server/backups"

interface HearthRealtimeQueryScope {
  exact: boolean
  queryKey: QueryKey
}

const exact = (queryKey: QueryKey): HearthRealtimeQueryScope => ({
  exact: true,
  queryKey,
})

const prefix = (queryKey: QueryKey): HearthRealtimeQueryScope => ({
  exact: false,
  queryKey,
})

const manualWebHostnamesKey = [...queryKeys.domains.settings, "manual"]
// Every App's backup settings, under `queryKeys.backups.app`.
const appBackupsKey = ["backups", "app"]

// Membership and read access determine which icon a group can show.
const groupQueries = [
  prefix(queryKeys.instanceGroups.all),
  exact(queryKeys.icons.index),
  prefix(queryKeys.icons.details),
]

// These lists are filtered by the viewer’s current grants, even when a
// change on one Relay leaves the viewer with access to the page.
const accessFilteredLists = [
  prefix(queryKeys.alerts.all),
  prefix(queryKeys.appDeployments.all({})),
  prefix(queryKeys.sharedValues),
  exact(queryKeys.tunnels),
  prefix(queryKeys.uptime.all),
]

const hearthRealtimeQueryScopes = {
  access: [
    ...accessFilteredLists,
    exact(queryKeys.securityPolicies.directory),
    ...groupQueries,
    exact(queryKeys.relay.reachability),
    prefix(queryKeys.servers.directory),
    prefix(queryKeys.servers.navigation),
    exact(queryKeys.apps.directory),
    exact(queryKeys.databases.directory),
    prefix(["infra-directory"]),
    prefix(["instance-inventory"]),
    exact(queryKeys.access.capabilities),
    exact(queryKeys.instanceTags),
    prefix(["resource-access"]),
    // Who owns an app, and whether the viewer may hand it on.
    prefix(["app-owner"]),
    prefix(["access-resources"]),
    prefix(["my-resource-invitations"]),
    prefix(["resource-invitation"]),
    prefix(["platform-invitations"]),
    prefix(["users"]),
    // In development the account menu lists everyone.
    exact(browserAccountsQueryKey),
  ],
  // Its lists read only their newest page again (`refreshActivity`).
  activity: [],
  "alert-channels": [exact(queryKeys.alertChannels)],
  alerts: [prefix(queryKeys.alerts.all)],
  uptime: [prefix(queryKeys.uptime.all)],
  "app-deployments": [prefix(["app-deployments"])],
  "app-directory": [
    exact(queryKeys.securityPolicies.directory),
    exact(queryKeys.apps.directory),
    exact(queryKeys.icons.index),
    // A deleted App leaves its group.
    prefix(queryKeys.instanceGroups.all),
    exact(queryKeys.instanceTags),
  ],
  apps: [
    prefix(["apps"]),
    prefix(["instance-inventory", "app"]),
    prefix(["web-routes"]),
    // Whether an app shows its repository follows its source type.
    prefix(["app-deployments", "summary"]),
  ],
  "backup-settings": [
    exact(queryKeys.backups.tagRetention),
    exact(queryKeys.instanceTagEffects),
    prefix(["backups", "policy"]),
    prefix(["backups", "usage"]),
  ],
  "backup-storage": [exact(queryKeys.backups.storage)],
  backups: [
    // How much each workspace keeps.
    exact(queryKeys.workspaces.mine),
    exact(queryKeys.workspaces.directory),
    prefix(queryKeys.workspaces.details),
    prefix(["backups", "usage"]),
    prefix(["backups", "app"]),
    exact(queryKeys.backups.unfinished),
  ],
  "database-credentials": [prefix(["databases"])],
  "database-directory": [
    exact(queryKeys.securityPolicies.directory),
    exact(queryKeys.databases.directory),
    exact(queryKeys.schedules.options),
    exact(queryKeys.icons.index),
    // A deleted database leaves its group.
    prefix(queryKeys.instanceGroups.all),
    exact(queryKeys.instanceTags),
  ],
  databases: [prefix(["instance-inventory", "database"])],
  domains: [
    prefix(queryKeys.servers.directory),
    prefix(queryKeys.servers.navigation),
    prefix(["domains"]),
  ],
  favorites: [exact(queryKeys.instanceFavorites)],
  icons: [exact(queryKeys.icons.index), prefix(queryKeys.icons.details)],
  "resource-migrations": [prefix(["resource-migrations"])],
  "file-activity": [prefix(["file-activity"])],
  "github-sync": [prefix(["github-sync"])],
  "instance-directory": [
    exact(queryKeys.securityPolicies.directory),
    prefix(queryKeys.servers.directory),
    prefix(queryKeys.servers.navigation),
    exact(queryKeys.schedules.options),
    exact(queryKeys.icons.index),
    // A deleted game server leaves its group.
    prefix(queryKeys.instanceGroups.all),
    exact(queryKeys.instanceTags),
  ],
  // Which group an instance is in, on the pages of its members.
  "instance-groups": groupQueries,
  "security-policies": [
    prefix(queryKeys.securityPolicies.all),
    prefix(queryKeys.securityPolicies.writeLimit),
    exact(queryKeys.linkedClis),
    exact(queryKeys.instanceTagEffects),
  ],
  // What a tag sets off follows schedules, policies, retention and variables, never
  // membership, so tag edits leave it be.
  "instance-tags": [
    prefix(["backups", "policy"]),
    prefix(["backups", "usage"]),
    prefix(queryKeys.securityPolicies.instances),
    exact(queryKeys.instanceTags),
    prefix(queryKeys.sharedValues),
    prefix(["backups", "runs"]),
  ],
  "instance-web-routes": [prefix(["web-routes"]), exact(manualWebHostnamesKey)],
  "kiln-settings": [prefix(queryKeys.kilnSettings.all)],
  "log-drain": [prefix(queryKeys.logDrain.all)],
  notifications: [exact(queryKeys.notifications)],
  preferences: [exact(queryKeys.uiPreferences)],
  "relay-health": [
    exact(queryKeys.relays),
    prefix(["instance-inventory", "relay"]),
  ],
  "relay-proxy": [
    prefix(["relays", "proxy"]),
    exact(queryKeys.relayProxyModes),
    prefix(["web-routes"]),
  ],
  "relay-volumes": [
    prefix(["relays", "volumes"]),
    prefix(appBackupsKey),
    exact(queryKeys.schedules.volumeOptions),
  ],
  relays: [
    // How many each workspace has, and so has room for.
    prefix(queryKeys.workspaces.all),
    exact(queryKeys.securityPolicies.directory),
    // Removing a Relay takes its instances out of their groups.
    ...groupQueries,
    prefix(["infra-directory"]),
    prefix(["instance-inventory"]),
    exact(queryKeys.access.capabilities),
    exact(queryKeys.instanceTags),
    exact(queryKeys.relay.reachability),
    exact(queryKeys.relays),
    exact(queryKeys.databases.directory),
    prefix(queryKeys.servers.directory),
    prefix(queryKeys.servers.navigation),
    exact(queryKeys.apps.directory),
    exact(queryKeys.domains.settings),
    exact(queryKeys.schedules.all),
    exact(queryKeys.schedules.options),
    exact(queryKeys.tunnels),
    prefix(["relays", "proxy"]),
    exact(queryKeys.relayProxyModes),
    // Pausing, resuming or removing a Relay changes what can be updated.
    exact(queryKeys.updateIndicator),
  ],
  "resource-deletions": [prefix(["resource-deletion"])],
  // A tag picker says what each tag's schedules do.
  schedules: [
    exact(queryKeys.schedules.all),
    exact(queryKeys.instanceTagEffects),
  ],
  security: [prefix(["security"])],
  tailscale: [exact(queryKeys.tunnels), exact(queryKeys.instanceTags)],
  // Only the sidebar's button: the updater holds its own reads still while
  // an update runs.
  updates: [exact(queryKeys.updateIndicator)],
  // What web route hostnames' certificates wait for, read with their DNS.
  "web-certificates": [prefix(["domains"])],
  workspaces: [
    prefix(queryKeys.workspaces.all),
    // Who may add Relays follows whose workspace they manage.
    exact(queryKeys.access.capabilities),
    // The Users page lists whoever is invited to one, and theirs.
    prefix(["users"]),
    // Everything on a Relay names the workspace that owns it.
    exact(queryKeys.relays),
    prefix(queryKeys.servers.directory),
    exact(queryKeys.apps.directory),
    exact(queryKeys.databases.directory),
    prefix(queryKeys.instanceGroups.all),
    prefix(["resource-access"]),
    prefix(["app-owner"]),
    // It lists the icons of workspaces someone is shown, and their owners'.
    exact(queryKeys.icons.index),
  ],
} satisfies Record<HearthRealtimeTopic, ReadonlyArray<HearthRealtimeQueryScope>>

function queryScopes(
  topic: HearthRealtimeTopic,
  scope: HearthRealtimeScope | undefined
): ReadonlyArray<HearthRealtimeQueryScope> {
  if (topic === "access" && scope) {
    // One Relay's access edit: refresh that Relay's records and what the
    // viewer can reach, never the platform user or invitation lists.
    return [
      ...accessFilteredLists,
      ...groupQueries,
      exact(queryKeys.relay.reachability),
      prefix(queryKeys.servers.directory),
      prefix(queryKeys.servers.navigation),
      exact(queryKeys.apps.directory),
      exact(queryKeys.databases.directory),
      prefix(["infra-directory"]),
      prefix(["instance-inventory"]),
      exact(queryKeys.access.capabilities),
      exact(queryKeys.instanceTags),
      prefix(["resource-access", scope.relayId]),
      prefix(["app-owner", scope.relayId]),
      prefix(["access-resources"]),
      prefix(["my-resource-invitations"]),
      prefix(["resource-invitation"]),
      // Inviting someone new adds an account to development's account menu.
      exact(browserAccountsQueryKey),
    ]
  }
  if (topic === "backup-settings" && scope) {
    return [
      prefix(["backups", "policy", scope.relayId]),
      prefix(["backups", "usage", scope.relayId]),
    ]
  }
  if (topic === "database-credentials" && scope?.databaseId) {
    return [
      exact(queryKeys.databases.credential(scope.relayId, scope.databaseId)),
    ]
  }
  if (topic === "domains" && scope?.instanceId) {
    return [
      prefix(queryKeys.servers.directory),
      prefix(queryKeys.servers.navigation),
      exact(queryKeys.domains.settings),
      exact(queryKeys.domains.instance(scope.relayId, scope.instanceId)),
    ]
  }
  if (topic === "file-activity" && scope?.instanceId) {
    return [exact(queryKeys.fileActivity(scope.relayId, scope.instanceId))]
  }
  if (topic === "apps" && scope) {
    return [
      prefix(["apps"]),
      prefix(instanceInventoryScope({ kind: "app", relayId: scope.relayId })),
      exact(queryKeys.relayWebRoutes(scope.relayId)),
    ]
  }
  if (topic === "databases" && scope) {
    return [
      prefix(
        instanceInventoryScope({ kind: "database", relayId: scope.relayId })
      ),
    ]
  }
  if (topic === "instance-web-routes" && scope?.instanceId) {
    return [
      exact(queryKeys.relay.webRoutes(scope.relayId, scope.instanceId)),
      exact(queryKeys.relayWebRoutes(scope.relayId)),
      // The Domains page lists the routes' hostnames Kiln keeps no record
      // for, read from the routes themselves.
      exact(manualWebHostnamesKey),
    ]
  }
  if (topic === "relay-volumes" && scope) {
    return [
      prefix(queryKeys.relayVolumes(scope.relayId)),
      // Which of an App's volumes are backed up follows the volumes it
      // mounts, and what they are called.
      prefix([...appBackupsKey, scope.relayId]),
      // The volumes the schedule editor offers.
      exact(queryKeys.schedules.volumeOptions),
    ]
  }
  if (topic === "relay-proxy" && scope) {
    return [
      prefix(queryKeys.relayProxy(scope.relayId)),
      exact(queryKeys.relayProxyModes),
      exact(queryKeys.relayWebRoutes(scope.relayId)),
      // The Traefik config only exists in Bundled mode.
      prefix(queryKeys.relayHostFiles(scope.relayId)),
    ]
  }
  if (topic === "relays" && scope) {
    return [
      ...hearthRealtimeQueryScopes.relays.filter(
        ({ queryKey }) => queryKey[0] !== "relays"
      ),
      exact(queryKeys.relays),
      prefix(queryKeys.relayProxy(scope.relayId)),
      exact(queryKeys.relayProxyModes),
      exact(queryKeys.relayWebRoutes(scope.relayId)),
      prefix(["databases", scope.relayId]),
    ]
  }
  return hearthRealtimeQueryScopes[topic]
}

export async function refreshHearthRealtimeTopics(
  queryClient: QueryClient,
  topics: ReadonlyArray<HearthRealtimeTopic>,
  scope?: HearthRealtimeScope,
  /** Reads the caller has already refreshed itself. */
  skip?: (query: Query) => boolean,
  /** The backups that changed, when several did at once. */
  backupIds = scope?.backupId ? [scope.backupId] : undefined
): Promise<void> {
  if (topics.includes("backups") || topics.includes("relays")) {
    await refreshBackupRuns(queryClient, backupIds)
  } else if (topics.includes("database-directory")) {
    await invalidateNameDependentBackupRuns(queryClient)
  }
  const scopeHashes = new Set<string>()
  const requestedScopes: Array<HearthRealtimeQueryScope> = []
  for (const topic of topics) {
    for (const queryScope of queryScopes(topic, scope)) {
      const hash = `${queryScope.exact}:${JSON.stringify(queryScope.queryKey)}`
      if (scopeHashes.has(hash)) continue
      scopeHashes.add(hash)
      requestedScopes.push(queryScope)
    }
  }
  const scopesToRefresh = requestedScopes.filter(
    (candidate, candidateIndex) =>
      !requestedScopes.some(
        (possiblePrefix, prefixIndex) =>
          candidateIndex !== prefixIndex &&
          !possiblePrefix.exact &&
          possiblePrefix.queryKey.length < candidate.queryKey.length &&
          possiblePrefix.queryKey.every(
            (part, partIndex) =>
              JSON.stringify(part) ===
              JSON.stringify(candidate.queryKey[partIndex])
          )
      )
  )
  const included = skip && ((query: Query) => !skip(query))
  await Promise.all([
    ...scopesToRefresh.map(({ exact, queryKey }) =>
      queryClient.invalidateQueries(
        { exact, queryKey, ...(included && { predicate: included }) },
        { throwOnError: true }
      )
    ),
    ...(topics.includes("activity") || topics.includes("relays")
      ? [refreshActivity(queryClient, included)]
      : []),
  ])
}

export function invalidateNameDependentBackupRuns(
  queryClient: QueryClient
): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => {
      const input = backupRunsInputFromQueryKey(query.queryKey)
      return Boolean(input && (input.search.trim() || input.sort === "target"))
    },
  })
}

/**
 * Rereads cached backup run lists: with a few runs, patches those into each
 * shown list; without, or with many, reads shown lists again as far as they're
 * loaded. Lists not shown are marked stale.
 */
export async function refreshBackupRuns(
  queryClient: QueryClient,
  backupIds: ReadonlyArray<string> | undefined,
  predicate?: (query: Query) => boolean
): Promise<void> {
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ["backups", "runs"],
    ...(predicate ? { predicate } : {}),
  })
  await Promise.all(
    queries.map(async (query) => {
      const input = backupRunsInputFromQueryKey(query.queryKey)
      if (!input) return
      if (query.getObserversCount() === 0) {
        // A page being opened may be reading this list already. That read can
        // miss this change, and finishing it would clear the mark.
        await queryClient.cancelQueries({
          exact: true,
          queryKey: query.queryKey,
        })
        await queryClient.invalidateQueries({
          exact: true,
          queryKey: query.queryKey,
          refetchType: "none",
        })
        return
      }
      if (!backupIds || backupIds.length > targetedBackupChangeLimit) {
        await rereadBackupRuns(queryClient, input)
        return
      }
      const takeAnswer = askForBackupRuns(query, backupIds)
      const changes = await Promise.all(
        backupIds.map(async (backupId) => ({
          backupId,
          replacement: await getBackupRunForQuery({
            data: { ...input, backupId },
          }),
        }))
      )
      // A read under way, of the first page or the next, may have missed these
      // changes and would write over them. `fetch` joins it.
      while (query.state.fetchStatus === "fetching") {
        await recoverPromise(
          () => query.fetch(),
          () => undefined
        )
      }
      // Its access changed, and another list took its place.
      if (queryClient.getQueryCache().get(query.queryHash) !== query) return
      // Patching would pass the rest of a stale list off as current.
      if (query.state.isInvalidated) {
        await rereadBackupRuns(queryClient, input)
        return
      }
      const current = queryClient.getQueryData<
        InfiniteData<BackupRunsPage, string | null>
      >(query.queryKey)
      let next = current
      for (const { backupId, replacement } of changes) {
        if (!takeAnswer(backupId)) continue
        const patch = patchBackupRunsData(next, backupId, replacement, input)
        if (patch.kind === "reread") {
          await rereadBackupRuns(queryClient, input)
          return
        }
        if (patch.kind === "update") next = patch.data
      }
      if (next !== current) queryClient.setQueryData(query.queryKey, next)
    })
  )
}

/**
 * Refreshes the backups someone just changed. The change is made either way,
 * so a list that can't be read says it's out of date rather than failing it.
 */
export async function refreshChangedBackupRuns(
  queryClient: QueryClient,
  backupIds: ReadonlyArray<string>
): Promise<void> {
  const refreshed = await recoverPromise(
    () => refreshBackupRuns(queryClient, backupIds).then(() => true),
    () => false
  )
  if (refreshed) return
  await recoverPromise(
    () => rereadShownBackupRuns(queryClient),
    () => undefined
  )
}

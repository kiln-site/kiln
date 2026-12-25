import * as React from "react"
import { instancePagePath } from "@workspace/contracts/instance-kind"
import { useQuery, useSuspenseQuery } from "@tanstack/react-query"
import { Activity, Bell, Users } from "lucide-react"
import type { InstancePickerItem } from "@/components/instance-picker"
import {
  kilnPickerKey,
  kilnPickerItem,
  serverPickerItem,
  relayPickerItem,
  databasePickerItem,
  appPickerItem,
  tunnelPickerItem,
} from "@/components/instance-picker-items"
import { useVisibleKilnHost } from "@/components/kiln/kiln-presentation"
import { tunnelPermissionsOf } from "@/components/tunnel/tunnel-data"
import {
  type InstanceFavorite,
  instanceFavoriteKey,
} from "@/lib/instance-favorites"
import {
  appDestinationHref,
  databaseDestinationHref,
  serverDestinationHref,
  relayDestinationHref,
  tunnelDestinationHref,
  accessibleDestinationsForApp,
  accessibleDestinationsForDatabase,
  accessibleDestinationsForServer,
  accessibleDestinationsForRelay,
  accessibleDestinationsForTunnel,
  accessibleHomeDestinations,
  accessibleInfrastructureDestinations,
  automationDestinations,
  backupDestinations,
  settingsDestinations,
  kilnDestinations,
  canAccessActivity,
  canAccessAutomations,
  canAccessBackups,
  canAccessMonitoring,
  monitoringDestinations,
  type NavigationAccessCapabilities,
  type NavigationIcon,
} from "@/lib/navigation-destinations"
import {
  appDirectoryQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverDirectoryQueryOptions,
  tunnelsQueryOptions,
} from "@/lib/query-options"
import { serverSelectionLimit } from "@/lib/server-navigation"
import {
  dashboardServerQueryOptions,
  dashboardSources,
} from "@/lib/dashboard-queries"
import { visitedInstance, type Visit } from "@/lib/recent-pages"

interface DashboardInstance extends InstancePickerItem {
  to: string
  tabs: readonly { to: string; label: string }[]
}

// Resolve both lists from the same permission-filtered directories. Only
// ask for the larger game server and tunnel lists if either needs them.
export function useDashboardDirectory(
  access: NavigationAccessCapabilities,
  favorites: InstanceFavorite[],
  visits: Visit[]
) {
  const { data: apps } = useSuspenseQuery(appDirectoryQueryOptions())
  const { data: databases } = useSuspenseQuery(
    managedDatabaseDirectoryQueryOptions()
  )
  const { data: relays } = useSuspenseQuery(relaysQueryOptions())
  const host = useVisibleKilnHost(access.isPlatformAdmin)
  const wanted = React.useMemo(
    () => dashboardSources(access, favorites, visits),
    [access, favorites, visits]
  )
  // Prefer the picker's full directory if it's already loaded.
  const showServers = wanted.serverIds.length > 0
  const large = wanted.serverIds.length > serverSelectionLimit
  const servers = useQuery({
    ...serverDirectoryQueryOptions(),
    enabled: (query) =>
      showServers && (large || query.state.data !== undefined),
  })
  const narrow = showServers && !large && !servers.data
  const selected = useQuery({
    ...dashboardServerQueryOptions(wanted.serverIds),
    enabled: narrow,
  })
  const directory = narrow ? selected : servers
  const tunnels = useQuery({
    ...tunnelsQueryOptions(),
    enabled: wanted.showTunnels,
  })
  // Disabling a query leaves its old data in the cache.
  const games = showServers ? directory.data : undefined
  const network = wanted.showTunnels ? tunnels.data : undefined
  const items = React.useMemo(() => {
    const entries = new Map<string, DashboardInstance>()
    function add<T extends { label: string }>(
      item: InstancePickerItem,
      tabs: readonly T[],
      href: (tab: T, id: string) => string
    ) {
      if (!tabs.length) return
      const { id, kind } = item.identity
      entries.set(id, {
        ...item,
        tabs: tabs.map((tab) => ({ label: tab.label, to: href(tab, id) })),
        to: instancePagePath(kind, id),
      })
    }
    for (const app of apps)
      if (wanted.ids.has(app.id))
        add(
          appPickerItem(app),
          accessibleDestinationsForApp(app, access),
          appDestinationHref
        )
    for (const db of databases)
      if (wanted.ids.has(db.id))
        add(
          databasePickerItem(db),
          accessibleDestinationsForDatabase(db, access),
          databaseDestinationHref
        )
    for (const game of games ?? [])
      if (wanted.ids.has(game.id))
        add(
          serverPickerItem(game),
          accessibleDestinationsForServer(game, access),
          serverDestinationHref
        )
    for (const relay of relays)
      if (wanted.ids.has(relay.id))
        add(
          relayPickerItem(relay),
          accessibleDestinationsForRelay(relay, access),
          relayDestinationHref
        )
    for (const tunnel of network?.tunnels ?? [])
      if (wanted.ids.has(tunnel.id))
        add(
          tunnelPickerItem(tunnel),
          accessibleDestinationsForTunnel(tunnelPermissionsOf(tunnel)),
          tunnelDestinationHref
        )
    if (access.isPlatformAdmin && wanted.ids.has(kilnPickerKey)) {
      entries.set(kilnPickerKey, {
        ...kilnPickerItem(host),
        tabs: [],
        to: "/kiln/system",
      })
    }
    return entries
  }, [apps, databases, relays, host, games, network, access, wanted])
  const starred = favorites.flatMap((favorite) => {
    const item = items.get(favorite.id)
    return item &&
      (favorite.kind === "kiln" ||
        instanceFavoriteKey(item.identity) === instanceFavoriteKey(favorite))
      ? [{ favorite, item }]
      : []
  })
  return {
    starred,
    items,
    loading:
      (showServers && directory.isLoading) ||
      (wanted.showTunnels && tunnels.isLoading),
    loadingFavorites:
      (wanted.favoriteServers && directory.isLoading) ||
      (wanted.favoriteTunnels && tunnels.isLoading),
    error:
      (wanted.favoriteServers ? directory.error : null) ??
      (wanted.favoriteTunnels ? tunnels.error : null),
  }
}

type Page = { icon: NavigationIcon; label: string; to: string }
export function recentPages(
  access: NavigationAccessCapabilities,
  visits: Visit[],
  items: Map<string, DashboardInstance>
) {
  const pages = new Map<string, Page & { section: string }>()
  function group(section: string, destinations: readonly Page[]) {
    for (const page of destinations) pages.set(page.to, { ...page, section })
  }
  group("Infra", accessibleInfrastructureDestinations(access))
  group(
    "Kiln",
    accessibleHomeDestinations(access).filter(
      (page) => page.to !== "/dashboard"
    )
  )
  if (access.canAdministerKiln) group("Kiln", kilnDestinations)
  if (canAccessAutomations(access)) group("Automations", automationDestinations)
  if (canAccessBackups(access)) group("Backups", backupDestinations)
  if (canAccessMonitoring(access)) group("Monitoring", monitoringDestinations)
  group("Settings", settingsDestinations)
  if (canAccessActivity(access))
    group("", [{ icon: Activity, label: "Activity", to: "/activity" }])
  if (access.canManageAccess)
    group("", [{ icon: Users, label: "Access", to: "/access" }])
  group("", [{ icon: Bell, label: "Notifications", to: "/notifications" }])
  // Rebuild every href from known destinations, never link to stored input.
  return visits
    .flatMap(
      (
        visit
      ): Array<
        | { page: Page & { section: string } }
        | { item: DashboardInstance; tab: string; to: string }
      > => {
        const page = pages.get(visit.path)
        if (page) return [{ page }]
        const route = visitedInstance(visit.path)
        if (!route) return []
        const item = items.get(route.id)
        const tab = item?.tabs.find(
          (t) => t.to.replace(/\/$/u, "") === visit.path
        )
        return item && tab ? [{ item, tab: tab.label, to: tab.to }] : []
      }
    )
    .slice(0, 7)
}

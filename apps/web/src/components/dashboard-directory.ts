import * as React from "react"
import { instancePagePath, instancePageSegments } from "@workspace/contracts"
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
  accessibleInfrastructureDestinations,
  automationDestinations,
  backupDestinations,
  settingsDestinations,
  homeDestinations,
  kilnDestinations,
  canAccessActivity,
  canAccessAutomations,
  canAccessBackups,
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
import { dashboardSources } from "@/lib/dashboard-queries"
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
  const wanted = React.useMemo(() => {
    const sources = dashboardSources(access, favorites)
    const ids = new Set(favorites.map((f) => f.id))
    const servers = new Set<string>()
    let tunnel = false
    for (const visit of visits) {
      const entry = visitedInstance(visit.path)
      if (!entry) continue
      ids.add(entry.id)
      if (
        entry.root === instancePageSegments.server &&
        !sources.favoriteServers.includes(entry.id)
      )
        servers.add(entry.id)
      if (entry.root === instancePageSegments.tunnel) tunnel = true
    }
    return {
      ...sources,
      ids,
      recentServers: [...servers],
      recentTunnel: tunnel,
    }
  }, [access, favorites, visits])
  const showServers =
    wanted.servers &&
    (wanted.favoriteServers.length > 0 || wanted.recentServers.length > 0)
  const showTunnels =
    wanted.tunnels && (wanted.favoriteTunnels || wanted.recentTunnel)
  // Reuse the picker's full directory when available. Otherwise keep the
  // loader's favorites separate from the browser's additional recent IDs.
  const large = wanted.favoriteServers.length > serverSelectionLimit
  const servers = useQuery({
    ...serverDirectoryQueryOptions(),
    enabled: (query) =>
      showServers && (large || query.state.data !== undefined),
  })
  const narrow = showServers && !large && !servers.data
  const favoriteServers = useQuery({
    ...serverDirectoryQueryOptions(wanted.favoriteServers),
    enabled: narrow && wanted.favoriteServers.length > 0,
  })
  const recentServers = useQuery({
    ...serverDirectoryQueryOptions(wanted.recentServers),
    enabled: narrow && wanted.recentServers.length > 0,
  })
  const tunnels = useQuery({
    ...tunnelsQueryOptions(),
    enabled: showTunnels,
  })
  // Disabling a query leaves its old data in the cache.
  const games = showServers ? servers.data : undefined
  const starredGames = narrow ? favoriteServers.data : undefined
  const recentGames = narrow ? recentServers.data : undefined
  const network = showTunnels ? tunnels.data : undefined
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
    for (const game of games ?? [
      ...(starredGames ?? []),
      ...(recentGames ?? []),
    ])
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
  }, [
    apps,
    databases,
    relays,
    host,
    games,
    starredGames,
    recentGames,
    network,
    access,
    wanted,
  ])
  const starred = favorites.flatMap((favorite) => {
    const item = items.get(favorite.id)
    return item &&
      (favorite.kind === "kiln" ||
        instanceFavoriteKey(item.identity) === instanceFavoriteKey(favorite))
      ? [{ favorite, item }]
      : []
  })
  const favoriteDirectory =
    wanted.favoriteServers.length === 0
      ? null
      : narrow
        ? favoriteServers
        : servers
  return {
    starred,
    items,
    loading:
      servers.isLoading ||
      favoriteServers.isLoading ||
      recentServers.isLoading ||
      tunnels.isLoading,
    loadingFavorites:
      favoriteDirectory?.isLoading ||
      (wanted.favoriteTunnels && tunnels.isLoading),
    error:
      favoriteDirectory?.error ??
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
    homeDestinations.filter((page) => page.to !== "/dashboard")
  )
  if (access.isPlatformAdmin) group("Kiln", kilnDestinations)
  if (canAccessAutomations(access)) group("Automations", automationDestinations)
  if (canAccessBackups(access)) group("Backups", backupDestinations)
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

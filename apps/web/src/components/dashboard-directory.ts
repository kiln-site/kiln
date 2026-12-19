import * as React from "react"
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
import { instanceRoots, visitedInstance, type Visit } from "@/lib/recent-pages"

interface DashboardInstance extends InstancePickerItem {
  to: string
  tabs: readonly { id: string; label: string }[]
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
    const ids = new Set(favorites.map((f) => f.id))
    const kinds = new Set<string>(
      favorites.map((f) =>
        f.kind === "kiln" ? kilnPickerKey : instanceRoots[f.kind]
      )
    )
    for (const visit of visits) {
      const entry = visitedInstance(visit.path)
      if (entry) {
        ids.add(entry.id)
        kinds.add(entry.root)
      }
    }
    return { ids, kinds }
  }, [favorites, visits])
  const infra = accessibleInfrastructureDestinations(access)
  const showServers =
    wanted.kinds.has("server") && infra.some((d) => d.to === "/infra/servers")
  const showTunnels =
    wanted.kinds.has("tunnel") && infra.some((d) => d.to === "/infra/tunnels")
  const servers = useQuery({
    ...serverDirectoryQueryOptions(),
    enabled: showServers,
  })
  const tunnels = useQuery({
    ...tunnelsQueryOptions(),
    enabled: showTunnels,
  })
  // Disabling a query leaves its old data in the cache.
  const games = showServers ? servers.data : undefined
  const network = showTunnels ? tunnels.data : undefined
  const items = React.useMemo(() => {
    const entries = new Map<string, DashboardInstance>()
    function add(item: InstancePickerItem, tabs: DashboardInstance["tabs"]) {
      if (!tabs.length) return
      const { id, kind } = item.identity
      entries.set(id, {
        ...item,
        tabs,
        to: "/" + instanceRoots[kind] + "/" + id,
      })
    }
    for (const app of apps)
      if (wanted.ids.has(app.id))
        add(appPickerItem(app), accessibleDestinationsForApp(app, access))
    for (const db of databases)
      if (wanted.ids.has(db.id))
        add(
          databasePickerItem(db),
          accessibleDestinationsForDatabase(db, access)
        )
    for (const game of games ?? [])
      if (wanted.ids.has(game.id))
        add(
          serverPickerItem(game),
          accessibleDestinationsForServer(game, access)
        )
    for (const relay of relays)
      if (wanted.ids.has(relay.id))
        add(
          relayPickerItem(relay),
          accessibleDestinationsForRelay(relay, access)
        )
    for (const tunnel of network?.tunnels ?? [])
      if (wanted.ids.has(tunnel.id))
        add(
          tunnelPickerItem(tunnel),
          accessibleDestinationsForTunnel(tunnelPermissionsOf(tunnel))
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
    loading: servers.isLoading || tunnels.isLoading,
    error:
      (showServers ? servers.error : null) ??
      (showTunnels ? tunnels.error : null),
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
        if (!item || instanceRoots[item.identity.kind] !== route.root) return []
        const tab = item.tabs.find((t) => t.id === route.tab)
        return tab ? [{ item, tab: tab.label, to: item.to + "/" + tab.id }] : []
      }
    )
    .slice(0, 7)
}

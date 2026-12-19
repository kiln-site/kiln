import * as React from "react"
import { useQuery, useSuspenseQuery } from "@tanstack/react-query"
import { Activity, Bell, Users } from "lucide-react"
import type { InstanceIdentity } from "@/components/instance-card"
import type { IdentityStatusPresentation } from "@/components/identity-name"
import {
  kilnPresentation,
  useVisibleKilnHost,
} from "@/components/kiln/kiln-presentation"
import {
  tunnelPermissionsOf,
  tunnelStatus,
} from "@/components/tunnel/tunnel-data"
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
import { visitedInstance, type Visit } from "@/lib/recent-pages"

export interface DashboardInstance {
  instance: InstanceIdentity
  name: string
  to: string
  meta: string
  status?: IdentityStatusPresentation
  tabs: readonly { id: string; label: string }[]
}

const roots = {
  app: "app",
  server: "server",
  database: "db",
  relay: "relay",
  tunnel: "tunnel",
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
      favorites.map((f) => roots[f.kind === "kiln" ? "relay" : f.kind])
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
  const servers = useQuery({
    ...serverDirectoryQueryOptions(),
    enabled:
      wanted.kinds.has("server") &&
      infra.some((d) => d.to === "/infra/servers"),
  })
  const tunnels = useQuery({
    ...tunnelsQueryOptions(),
    enabled:
      wanted.kinds.has("tunnel") &&
      infra.some((d) => d.to === "/infra/tunnels"),
  })
  const { data: games } = servers
  const { data: network } = tunnels
  const items = React.useMemo(() => {
    const entries = new Map<string, DashboardInstance>()
    function add(
      instance: InstanceIdentity,
      name: string,
      meta: string,
      tabs: DashboardInstance["tabs"],
      status?: IdentityStatusPresentation
    ) {
      if (!tabs.length) return
      entries.set(instance.id, {
        instance,
        name,
        meta,
        tabs,
        status,
        to: "/" + roots[instance.kind] + "/" + instance.id,
      })
    }
    for (const app of apps)
      if (wanted.ids.has(app.id)) {
        add(
          { kind: "app", id: app.id, relayId: app.relayId },
          app.name,
          "App · " + app.relayName,
          accessibleDestinationsForApp(app, access)
        )
      }
    for (const db of databases)
      if (wanted.ids.has(db.id)) {
        add(
          { kind: "database", id: db.id, relayId: db.relayId },
          db.name,
          "Database · " + db.relayName,
          accessibleDestinationsForDatabase(db, access)
        )
      }
    for (const game of games ?? [])
      if (wanted.ids.has(game.id)) {
        add(
          {
            kind: "server",
            id: game.id,
            relayId: game.relayId,
            brickId: game.brickId,
            implementation: game.implementation,
          },
          game.name,
          "Game server · " + game.relayName,
          accessibleDestinationsForServer(game, access)
        )
      }
    for (const relay of relays)
      if (wanted.ids.has(relay.id)) {
        add(
          { kind: "relay", id: relay.id, relayId: relay.id },
          relay.name,
          "Relay",
          accessibleDestinationsForRelay(relay, access)
        )
      }
    for (const tunnel of network?.tunnels ?? [])
      if (wanted.ids.has(tunnel.id)) {
        add(
          { kind: "tunnel", id: tunnel.id, relayId: tunnel.id },
          tunnel.name,
          "Tunnel",
          accessibleDestinationsForTunnel(tunnelPermissionsOf(tunnel)),
          tunnelStatus(tunnel)
        )
      }
    if (access.isPlatformAdmin && wanted.ids.has("kiln")) {
      const instance = {
        kind: "relay" as const,
        id: host?.relayId ?? "",
        relayId: host?.relayId ?? "",
        platform: true,
      }
      entries.set("kiln", {
        instance,
        name: "Kiln",
        meta: host ? "Hearth · " + host.relayName : "Hearth",
        status: kilnPresentation(host),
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
        instanceFavoriteKey(item.instance) === instanceFavoriteKey(favorite))
      ? [{ favorite, item }]
      : []
  })
  return {
    starred,
    items,
    loading: servers.isLoading || tunnels.isLoading,
    error: servers.error ?? tunnels.error,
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
    homeDestinations.filter((page) => page.to !== "/")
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
        const tab = item?.tabs.find((t) => t.id === route.tab)
        return item && tab
          ? [{ item, tab: tab.label, to: item.to + "/" + tab.id }]
          : []
      }
    )
    .slice(0, 7)
}

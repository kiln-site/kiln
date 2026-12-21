import { queryOptions } from "@tanstack/react-query"
import { instancePageSegments } from "@workspace/contracts/instance-kind"

import type { InstanceFavorite } from "@/lib/instance-favorites"
import {
  accessibleInfrastructureDestinations,
  type NavigationAccessCapabilities,
} from "@/lib/navigation-destinations"
import { serverDirectoryQueryOptions } from "@/lib/query-options"
import { visitedInstance, type Visit } from "@/lib/recent-pages"

// Resolve the union once. Starring or unstarring a recently visited game
// server changes where it appears without changing the directory query.
export function dashboardSources(
  access: NavigationAccessCapabilities,
  favorites: InstanceFavorite[],
  visits: Visit[]
) {
  const infra = accessibleInfrastructureDestinations(access)
  const servers = infra.some((d) => d.to === "/infra/servers")
  const tunnels = infra.some((d) => d.to === "/infra/tunnels")
  const ids = new Set(favorites.map((f) => f.id))
  const serverIds = new Set(
    servers ? favorites.filter((f) => f.kind === "server").map((f) => f.id) : []
  )
  const favoriteServers = serverIds.size > 0
  const favoriteTunnels = tunnels && favorites.some((f) => f.kind === "tunnel")
  let showTunnels = favoriteTunnels
  for (const visit of visits) {
    const entry = visitedInstance(visit.path)
    if (!entry) continue
    ids.add(entry.id)
    if (servers && entry.root === instancePageSegments.server)
      serverIds.add(entry.id)
    if (tunnels && entry.root === instancePageSegments.tunnel)
      showTunnels = true
  }
  return {
    ids,
    serverIds: [...serverIds],
    favoriteServers,
    favoriteTunnels,
    showTunnels,
  }
}

export function dashboardServerQueryOptions(ids: string[]) {
  return queryOptions({
    ...serverDirectoryQueryOptions(ids),
    // While a different selection loads, keep only rows still requested.
    placeholderData: (previous, query) => {
      if (query?.state.isInvalidated) return undefined
      const kept = previous?.filter((row) => ids.includes(row.id))
      return kept?.length ? kept : undefined
    },
  })
}

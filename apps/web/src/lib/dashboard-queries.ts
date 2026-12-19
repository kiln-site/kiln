import type { InstanceFavorite } from "@/lib/instance-favorites"
import {
  accessibleInfrastructureDestinations,
  type NavigationAccessCapabilities,
} from "@/lib/navigation-destinations"

// The route warms exactly the directories the cards will use. A recent
// visit may need another row once the browser reads its own history.
export function dashboardSources(
  access: NavigationAccessCapabilities,
  favorites: InstanceFavorite[]
) {
  const infra = accessibleInfrastructureDestinations(access)
  const servers = infra.some((d) => d.to === "/infra/servers")
  const tunnels = infra.some((d) => d.to === "/infra/tunnels")
  return {
    servers,
    tunnels,
    favoriteServers: servers
      ? favorites.filter((f) => f.kind === "server").map((f) => f.id)
      : [],
    favoriteTunnels: tunnels && favorites.some((f) => f.kind === "tunnel"),
  }
}

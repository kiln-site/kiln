import { createFileRoute } from "@tanstack/react-router"

import { Dashboard } from "@/components/dashboard"
import { notificationsQueryOptions } from "@/lib/collections/notifications"
import { accessibleInfrastructureDestinations } from "@/lib/navigation-destinations"
import { serverSelectionLimit } from "@/lib/server-navigation"
import { dashboardSources } from "@/lib/dashboard-queries"
import { pageTitle } from "@/lib/page-title"
import {
  deploymentsQueryOptions,
  instanceFavoritesQueryOptions,
  serverDirectoryQueryOptions,
  tunnelsQueryOptions,
} from "@/lib/query-options"
import { routeAccessCapabilities } from "@/lib/route-access"

export const Route = createFileRoute("/_app/dashboard")({
  loader: async ({ context: { queryClient } }) => {
    const access = await routeAccessCapabilities(queryClient)
    // Start the same reads as the inbox and Deployments page while the
    // frame loads. Neither should block navigation or fail the page.
    void queryClient.prefetchQuery(notificationsQueryOptions())
    const infra = accessibleInfrastructureDestinations(access)
    if (infra.some((d) => d.to === "/infra/deployments")) {
      void queryClient.prefetchInfiniteQuery(deploymentsQueryOptions({}))
    }
    const favorites = await queryClient.ensureQueryData(
      instanceFavoritesQueryOptions()
    )
    const { favoriteServers, favoriteTunnels } = dashboardSources(
      access,
      favorites
    )
    const full = serverDirectoryQueryOptions()
    if (favoriteServers.length)
      void queryClient.prefetchQuery(
        favoriteServers.length > serverSelectionLimit ||
          queryClient.getQueryData(full.queryKey)
          ? full
          : serverDirectoryQueryOptions(favoriteServers)
      )
    if (favoriteTunnels) void queryClient.prefetchQuery(tunnelsQueryOptions())
  },
  head: () => ({ meta: [{ title: pageTitle("Dashboard") }] }),
  component: Dashboard,
})

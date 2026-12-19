import { createFileRoute } from "@tanstack/react-router"

import { Dashboard } from "@/components/dashboard"
import { notificationsQueryOptions } from "@/lib/collections/notifications"
import { accessibleInfrastructureDestinations } from "@/lib/navigation-destinations"
import { serverSelectionLimit } from "@/lib/server-navigation"
import { readRecentPages } from "@/lib/recent-pages"
import {
  dashboardServerQueryOptions,
  dashboardSources,
} from "@/lib/dashboard-queries"
import { pageTitle } from "@/lib/page-title"
import {
  deploymentsQueryOptions,
  instanceFavoritesQueryOptions,
  serverDirectoryQueryOptions,
  tunnelsQueryOptions,
} from "@/lib/query-options"
import { routeAccessCapabilities } from "@/lib/route-access"

export const Route = createFileRoute("/_app/dashboard")({
  loader: async ({ context: { queryClient, user } }) => {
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
    const { serverIds, showTunnels } = dashboardSources(
      access,
      favorites,
      readRecentPages(user.id)
    )
    const full = serverDirectoryQueryOptions()
    if (serverIds.length)
      void queryClient.prefetchQuery(
        serverIds.length > serverSelectionLimit ||
          queryClient.getQueryData(full.queryKey)
          ? full
          : dashboardServerQueryOptions(serverIds)
      )
    if (showTunnels) void queryClient.prefetchQuery(tunnelsQueryOptions())
  },
  head: () => ({ meta: [{ title: pageTitle("Dashboard") }] }),
  component: Dashboard,
})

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
  openAlertsQueryOptions,
  serverDirectoryQueryOptions,
  tunnelsQueryOptions,
} from "@/lib/query-options"
import { routeAccessCapabilities } from "@/lib/route-access"

export const Route = createFileRoute("/_app/dashboard")({
  loader: async ({ context: { queryClient, user } }) => {
    const access = await routeAccessCapabilities(queryClient)
    // Start the same reads as the inbox and Deployments page while the
    // frame loads. Keep client navigation non-blocking if either is slow.
    void queryClient.prefetchQuery(notificationsQueryOptions())
    void queryClient.prefetchQuery(openAlertsQueryOptions())
    const infra = accessibleInfrastructureDestinations(access)
    const deployments = infra.some((d) => d.to === "/infra/deployments")
      ? queryClient.prefetchInfiniteQuery(deploymentsQueryOptions({}))
      : undefined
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
    // A pending deployment list can settle after the HTML is rendered but
    // before hydration, replacing the loading message on the first render.
    if (import.meta.env.SSR) await deployments
  },
  head: () => ({ meta: [{ title: pageTitle("Dashboard") }] }),
  component: Dashboard,
})

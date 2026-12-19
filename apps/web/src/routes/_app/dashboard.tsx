import { createFileRoute } from "@tanstack/react-router"

import { Dashboard } from "@/components/dashboard"
import { notificationsQueryOptions } from "@/lib/collections/notifications"
import { accessibleInfrastructureDestinations } from "@/lib/navigation-destinations"
import { pageTitle } from "@/lib/page-title"
import { deploymentsQueryOptions } from "@/lib/query-options"
import { routeAccessCapabilities } from "@/lib/route-access"

export const Route = createFileRoute("/_app/dashboard")({
  loader: async ({ context: { queryClient } }) => {
    const access = await routeAccessCapabilities(queryClient)
    // Start the same reads as the inbox and Deployments page while the
    // frame loads. Neither should block navigation or fail the page.
    void queryClient.prefetchQuery(notificationsQueryOptions())
    if (
      accessibleInfrastructureDestinations(access).some(
        (d) => d.to === "/infra/deployments"
      )
    ) {
      void queryClient.prefetchInfiniteQuery(deploymentsQueryOptions({}))
    }
  },
  head: () => ({ meta: [{ title: pageTitle("Dashboard") }] }),
  component: Dashboard,
})

import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import { AlertsPage } from "@/components/alerts/alerts-page"
import { pageTitle } from "@/lib/page-title"
import {
  accessCapabilitiesQueryOptions,
  alertChannelsQueryOptions,
  openAlertsQueryOptions,
  resolvedAlertsQueryOptions,
} from "@/lib/query-options"

export const Route = createFileRoute("/_app/monitoring/alerts")({
  validateSearch: z.object({ scope: z.enum(["instance", "kiln"]).optional() }),
  loaderDeps: ({ search: { scope } }) => ({ scope }),
  loader: async ({ context: { queryClient }, deps: { scope } }) => {
    void queryClient.prefetchInfiniteQuery(resolvedAlertsQueryOptions(scope))
    const { isPlatformAdmin } = await queryClient.ensureQueryData(
      accessCapabilitiesQueryOptions()
    )
    await Promise.all([
      queryClient.prefetchQuery(openAlertsQueryOptions()),
      isPlatformAdmin && queryClient.prefetchQuery(alertChannelsQueryOptions()),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Alerts") }] }),
  component: AlertsRoute,
})

function AlertsRoute() {
  return <AlertsPage scope={Route.useSearch().scope} />
}

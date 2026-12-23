import { createFileRoute } from "@tanstack/react-router"

import { UptimePage } from "@/components/monitoring/uptime-page"
import { pageTitle } from "@/lib/page-title"
import { uptimeQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/monitoring/uptime")({
  loader: ({ context: { queryClient } }) =>
    queryClient.prefetchQuery(uptimeQueryOptions()),
  head: () => ({ meta: [{ title: pageTitle("Uptime") }] }),
  component: UptimePage,
})

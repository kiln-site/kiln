import { createFileRoute } from "@tanstack/react-router"

import { DestinationsPage } from "@/components/destinations/destinations-page"
import {
  appDestinationsQuery,
  backupStorageQueryOptions,
} from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/backups/destinations")({
  loader: async ({ context }) => {
    void context.queryClient.prefetchQuery(appDestinationsQuery)
    await context.queryClient.ensureQueryData(backupStorageQueryOptions())
  },
  head: () => ({ meta: [{ title: pageTitle("Destinations") }] }),
  component: DestinationsPage,
})

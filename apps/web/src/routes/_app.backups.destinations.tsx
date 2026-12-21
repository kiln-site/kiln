import { createFileRoute } from "@tanstack/react-router"

import { DestinationsPage } from "@/components/destinations/destinations-page"
import {
  appDestinationsQuery,
  backupStorageQueryOptions,
} from "@/lib/query-options"
import { openWithQuery } from "@/lib/page-reads"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/backups/destinations")({
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(backupStorageQueryOptions()),
      openWithQuery(context.queryClient, appDestinationsQuery),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Destinations") }] }),
  component: DestinationsPage,
})

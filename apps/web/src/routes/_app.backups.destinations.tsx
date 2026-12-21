import { createFileRoute } from "@tanstack/react-router"

import { DestinationsPage } from "@/components/destinations/destinations-page"
import {
  appDestinationsQuery,
  backupStorageQueryOptions,
} from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/backups/destinations")({
  loader: async ({ context }) => {
    const apps = context.queryClient.prefetchQuery(appDestinationsQuery)
    await context.queryClient.ensureQueryData(backupStorageQueryOptions())
    // Render the same App rows the browser will hydrate. Client navigation
    // can still show the storage table while the App rows are loading.
    if (import.meta.env.SSR) await apps
  },
  head: () => ({ meta: [{ title: pageTitle("Destinations") }] }),
  component: DestinationsPage,
})

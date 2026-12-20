import { createFileRoute } from "@tanstack/react-router"

import { DatabaseNetworkPage } from "@/components/network/database-network"
import { startNetworkPageReads } from "@/lib/network-page-reads"
import { pageTitle } from "@/lib/page-title"
import { requireDatabaseDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/db/$databaseId/network")({
  beforeLoad: async ({ context, params }) => {
    await requireDatabaseDestinationAccess(
      context.queryClient,
      context.database,
      "network",
      params.databaseId
    )
  },
  loader: ({ context }) =>
    startNetworkPageReads(context.queryClient, "database", context.database),
  component: DatabaseNetworkPage,
  head: () => ({ meta: [{ title: pageTitle("Network") }] }),
})

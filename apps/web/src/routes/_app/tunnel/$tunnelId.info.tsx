import { createFileRoute } from "@tanstack/react-router"

import { TunnelInfoPage } from "@/components/tunnel/tunnel-info-page"
import { tunnelRootQueryOptions } from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"
import { requireTunnelDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/tunnel/$tunnelId/info")({
  beforeLoad: ({ context }) =>
    requireTunnelDestinationAccess(context.tunnel, "info"),
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(
      tunnelRootQueryOptions(context.tunnel.id)
    ),
  component: TunnelInfoPage,
  head: () => ({ meta: [{ title: pageTitle("Info") }] }),
})

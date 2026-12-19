import { createFileRoute } from "@tanstack/react-router"

import { RelayConnectionsPage } from "@/components/relay/relay-connections-page"
import {
  hearthEdgeQueryOptions,
  relayControlDialQueryOptions,
} from "@/lib/query-options"
import { renderRead } from "@/lib/render-reads"
import { pageTitle } from "@/lib/page-title"
import { requireRelayDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/relay/$relayId/connections")({
  beforeLoad: async ({ context, params }) => {
    await requireRelayDestinationAccess(
      context.queryClient,
      context.relay,
      "connections",
      params.relayId
    )
  },
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(
        renderRead(
          "relay-control-dial",
          relayControlDialQueryOptions(context.relay.id)
        )
      ),
      context.queryClient.ensureQueryData(hearthEdgeQueryOptions()),
    ])
  },
  component: RelayConnectionsPage,
  head: () => ({ meta: [{ title: pageTitle("Connections") }] }),
})

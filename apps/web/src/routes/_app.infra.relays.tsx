import { z } from "zod"
import { createFileRoute } from "@tanstack/react-router"
import { relayJoinIdPattern } from "@workspace/contracts/relay-join"

import { RelaysPage } from "@/components/relays-page"
import {
  DATA_TABLE_SEARCH_MAX_LENGTH,
  useDataTableSearchStore,
} from "@/lib/data-table-search"
import { pageTitle } from "@/lib/page-title"
import { preloadCollections } from "@/lib/preload-collections"
import { requireInfrastructureDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/infra/relays")({
  validateSearch: z.object({
    invitation: z.uuid().optional(),
    // A join to confirm, from the link a joining Relay's installer prints.
    join: z.string().regex(relayJoinIdPattern).optional(),
    search: z.string().max(DATA_TABLE_SEARCH_MAX_LENGTH).optional(),
  }),
  beforeLoad: async ({ context }) => {
    await requireInfrastructureDestinationAccess(
      context.queryClient,
      "/infra/relays"
    )
  },
  // A Hearth database read, so the first HTML can include every row.
  loader: async ({ context }) => {
    await preloadCollections(context.queryClient, "relays")
  },
  head: () => ({ meta: [{ title: pageTitle("Relays") }] }),
  component: InfraRelaysRoute,
})

function InfraRelaysRoute() {
  const { join, search = "" } = Route.useSearch()
  const searchStore = useDataTableSearchStore(search)

  return <RelaysPage joinId={join} searchStore={searchStore} />
}

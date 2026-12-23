import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import { RegistriesPage } from "@/components/registries/registries-page"
import {
  DATA_TABLE_SEARCH_MAX_LENGTH,
  useDataTableSearchStore,
} from "@/lib/data-table-search"
import { pageTitle } from "@/lib/page-title"
import {
  registryLoginsQueryOptions,
  relaySnapshotQueryOptions,
} from "@/lib/query-options"
import { requireInfrastructureDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/infra/registries")({
  validateSearch: z.object({
    search: z.string().max(DATA_TABLE_SEARCH_MAX_LENGTH).optional(),
  }),
  beforeLoad: async ({ context }) => {
    await requireInfrastructureDestinationAccess(
      context.queryClient,
      "/infra/registries"
    )
  },
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(registryLoginsQueryOptions()),
      context.queryClient.ensureQueryData(relaySnapshotQueryOptions()),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Registries") }] }),
  component: InfraRegistriesRoute,
})

function InfraRegistriesRoute() {
  const { search = "" } = Route.useSearch()
  return <RegistriesPage searchStore={useDataTableSearchStore(search)} />
}

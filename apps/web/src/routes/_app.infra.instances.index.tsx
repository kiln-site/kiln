import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import { InstancesPage } from "@/components/instance-groups/instances-page"
import {
  infraAppsCollectionOptions,
  infraDatabasesCollectionOptions,
  infraServersCollectionOptions,
} from "@/lib/collections/infra-directories"
import {
  DATA_TABLE_SEARCH_MAX_LENGTH,
  useDataTableSearchStore,
} from "@/lib/data-table-search"
import { infraRelayOptionsQueryOptions } from "@/lib/infra-directory"
import {
  instanceStatusFilters,
  type InstanceFilters,
} from "@/lib/instance-filters"
import { pageTitle } from "@/lib/page-title"
import { instanceGroupsQueryOptions, tagsQuery } from "@/lib/query-options"
import { requireInfrastructureDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/infra/instances/")({
  validateSearch: z.object({
    favorites: z.boolean().optional(),
    // A group's ID, or `none` for those in no group.
    tag: z.uuid().optional(),
    group: z.string().max(64).optional(),
    invitation: z.uuid().optional(),
    kind: z.enum(["app", "database", "server"]).optional(),
    relay: z.string().max(64).optional(),
    search: z.string().max(DATA_TABLE_SEARCH_MAX_LENGTH).optional(),
    status: z.enum(instanceStatusFilters).optional(),
  }),
  beforeLoad: async ({ context }) => {
    await requireInfrastructureDestinationAccess(
      context.queryClient,
      "/infra/instances"
    )
  },
  // Hearth database reads only, so the first HTML has every row, the
  // groups they're in, and what the add button offers.
  loader: async ({ context }) => {
    await Promise.all([
      context.dbClient.collection(infraServersCollectionOptions).preload(),
      context.dbClient.collection(infraAppsCollectionOptions).preload(),
      context.dbClient.collection(infraDatabasesCollectionOptions).preload(),
      context.queryClient.ensureQueryData(instanceGroupsQueryOptions()),
      context.queryClient.ensureQueryData(tagsQuery),
      context.queryClient.ensureQueryData(infraRelayOptionsQueryOptions("app")),
      context.queryClient.ensureQueryData(
        infraRelayOptionsQueryOptions("database")
      ),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Instances") }] }),
  component: InstancesRoute,
})

function InstancesRoute() {
  const {
    favorites,
    tag,
    group,
    kind,
    relay,
    search = "",
    status,
  } = Route.useSearch()
  const navigate = Route.useNavigate()
  const searchStore = useDataTableSearchStore(search)
  const filters: InstanceFilters = {
    favorites,
    tag,
    group,
    kind,
    relay,
    status,
  }
  return (
    <InstancesPage
      filters={filters}
      searchStore={searchStore}
      onFiltersChange={(next) =>
        void navigate({
          replace: true,
          search: (previous) => ({
            ...previous,
            favorites: next.favorites || undefined,
            tag: next.tag,
            group: next.group,
            kind: next.kind,
            relay: next.relay,
            status: next.status,
          }),
        })
      }
    />
  )
}

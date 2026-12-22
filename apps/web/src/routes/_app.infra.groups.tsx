import { createFileRoute, Outlet } from "@tanstack/react-router"
import { z } from "zod"

import { GroupsPage } from "@/components/instance-groups/groups-page"
import {
  DATA_TABLE_SEARCH_MAX_LENGTH,
  useDataTableSearchStore,
} from "@/lib/data-table-search"
import { pageTitle } from "@/lib/page-title"
import {
  appDirectoryQueryOptions,
  instanceGroupsQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  serverDirectoryQueryOptions,
} from "@/lib/query-options"
import { requireInfrastructureDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/infra/groups")({
  validateSearch: z.object({
    search: z.string().max(DATA_TABLE_SEARCH_MAX_LENGTH).optional(),
  }),
  beforeLoad: async ({ context }) => {
    await requireInfrastructureDestinationAccess(
      context.queryClient,
      "/infra/groups"
    )
  },
  // The groups, and the instances a new group can be made of.
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(instanceGroupsQueryOptions()),
      context.queryClient.ensureQueryData(serverDirectoryQueryOptions()),
      context.queryClient.ensureQueryData(appDirectoryQueryOptions()),
      context.queryClient.ensureQueryData(
        managedDatabaseDirectoryQueryOptions()
      ),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Groups") }] }),
  component: GroupsRoute,
})

function GroupsRoute() {
  const { search = "" } = Route.useSearch()
  const searchStore = useDataTableSearchStore(search)
  // A group opens as a dialog over the table, at its own address.
  return (
    <>
      <GroupsPage searchStore={searchStore} />
      <Outlet />
    </>
  )
}

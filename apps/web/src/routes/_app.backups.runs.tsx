import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"

import { BackupsPage } from "@/components/backups-page"
import {
  createBackupSearchStore,
  type BackupFilters,
} from "@/components/backups/state"
import {
  appDirectoryQueryOptions,
  backupStorageQueryOptions,
  backupRunsInfiniteQueryOptions,
  accessCapabilitiesQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaySnapshotQueryOptions,
} from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/backups/runs")({
  // A resource selection needs the directories to resolve it. The default
  // list can start alongside those reads, including search and status links.
  loaderDeps: ({ search }) => ({
    kind: search.kind,
    server: search.server,
    search: search.search,
    status: search.status,
  }),
  loader: async ({ context, deps }) => {
    await Promise.all([
      import.meta.env.SSR &&
        !deps.kind &&
        !deps.server &&
        context.queryClient.prefetchInfiniteQuery({
          ...backupRunsInfiniteQueryOptions({
            direction: "desc",
            sort: "createdAt",
            search: deps.search ?? "",
            status: deps.status ?? null,
          }),
          retry: false,
        }),
      context.queryClient.ensureQueryData(backupStorageQueryOptions()),
      context.queryClient.ensureQueryData(accessCapabilitiesQueryOptions()),
      context.queryClient.ensureQueryData(relaySnapshotQueryOptions()),
      context.queryClient.ensureQueryData(appDirectoryQueryOptions()),
      context.queryClient.ensureQueryData(
        managedDatabaseDirectoryQueryOptions()
      ),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Backup Runs") }] }),
  component: BackupRunsRoute,
})

function BackupRunsRoute() {
  const filters = Route.useSearch()
  const navigate = Route.useNavigate()
  const [searchStore] = React.useState(() =>
    createBackupSearchStore(filters.search ?? "")
  )

  React.useLayoutEffect(() => {
    searchStore.set(filters.search ?? "")
  }, [filters.search, searchStore])

  const updateFilters = React.useCallback(
    (change: Partial<BackupFilters>) => {
      void navigate({
        replace: true,
        search: (previous) => ({ ...previous, ...change }),
      })
    },
    [navigate]
  )

  return (
    <BackupsPage
      filters={filters}
      searchStore={searchStore}
      onFiltersChange={updateFilters}
    />
  )
}

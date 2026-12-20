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
  relaysQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  serverDirectoryQueryOptions,
} from "@/lib/query-options"
import {
  backupRunsSelection,
  enabledBackupRelays,
  initialBackupOrder,
} from "@/lib/backup-runs-selection"
import { renderRead } from "@/lib/render-reads"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/backups/runs")({
  loaderDeps: ({
    search: { kind, relay, server, volume, search, status },
  }) => ({
    kind,
    relay,
    server,
    volume,
    search,
    status,
  }),
  loader: async ({ context: { queryClient }, deps }) => {
    const directories = {
      app: queryClient.ensureQueryData(appDirectoryQueryOptions()),
      database: queryClient.ensureQueryData(
        managedDatabaseDirectoryQueryOptions()
      ),
      server: queryClient.ensureQueryData(serverDirectoryQueryOptions()),
      relay: queryClient
        .ensureQueryData(relaysQueryOptions())
        .then(enabledBackupRelays),
    }
    const loadRuns = async () => {
      // Local search, sorting and status are owned by the mounted table.
      if (!import.meta.env.SSR) return
      const resources = deps.server
        ? await directories[deps.kind ?? "server"]
        : []
      const selection = backupRunsSelection(deps, resources)
      const options = backupRunsInfiniteQueryOptions({
        ...initialBackupOrder,
        ...selection,
        search: deps.search ?? "",
        status: deps.status,
      })
      // Only a whole App needs the Relay to discover its volumes. Stream
      // that page while the shell renders. Catalog-only reads go in the HTML.
      if (selection.app) {
        void queryClient.prefetchInfiniteQuery(
          renderRead("backup-runs", options)
        )
        return
      }
      await queryClient.prefetchInfiniteQuery({ ...options, retry: false })
    }
    await Promise.all([
      ...Object.values(directories),
      queryClient.ensureQueryData(backupStorageQueryOptions()),
      loadRuns(),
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

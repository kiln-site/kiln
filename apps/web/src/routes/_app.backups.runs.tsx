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
  tagsQuery,
  unfinishedRestoresQueryOptions,
} from "@/lib/query-options"
import {
  backupRunsSelection,
  enabledBackupRelays,
  initialBackupOrder,
} from "@/lib/backup-runs-selection"
import { openWith, openWithQuery } from "@/lib/page-reads"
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
  loader: async ({ cause, context: { queryClient }, deps }) => {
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
    // This asks every Relay, so it starts with the page but isn't waited for.
    void queryClient.prefetchQuery(
      renderRead("unfinished-restores", unfinishedRestoresQueryOptions())
    )
    const startRuns = async () => {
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
      if (queryClient.getQueryData(options.queryKey)) return {}
      // Only a whole App needs the Relay to discover its volumes. Stream
      // that page while the shell renders. Catalog-only reads go in the HTML.
      const streams = import.meta.env.SSR && Boolean(selection.app)
      const read = queryClient.prefetchInfiniteQuery(
        streams
          ? renderRead("backup-runs", options)
          : { ...options, retry: false }
      )
      // Wrapped, since awaiting this waits for the start and not the read.
      return streams ? {} : { read }
    }
    // Once open, the table reads for its own search, sorting and filters.
    const starting = cause === "stay" ? undefined : startRuns()
    // Every row's tag button depends on these.
    const tags = openWithQuery(queryClient, tagsQuery)
    await Promise.all([
      ...Object.values(directories),
      queryClient.ensureQueryData(backupStorageQueryOptions()),
      starting,
    ])
    const runs = await starting
    await openWith(Promise.all([tags, runs?.read]))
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

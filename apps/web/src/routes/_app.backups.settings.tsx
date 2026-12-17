import { z } from "zod"
import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"

import { tagsQuery } from "@/components/tags"
import { BackupSettingsPage } from "@/components/backups-page"
import type { BackupFilters } from "@/components/backups/state"
import {
  accessCapabilitiesQueryOptions,
  appDirectoryQueryOptions,
  tagRetentionQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaySnapshotQueryOptions,
} from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/backups/settings")({
  validateSearch: z.object({ tag: z.uuid().optional() }),
  loader: async ({ context }) => {
    const admin = context.queryClient.getQueryData(
      accessCapabilitiesQueryOptions().queryKey
    )?.isPlatformAdmin
    await Promise.all([
      admin && context.queryClient.ensureQueryData(tagsQuery),
      admin && context.queryClient.ensureQueryData(tagRetentionQueryOptions()),
      context.queryClient.ensureQueryData(relaySnapshotQueryOptions()),
      context.queryClient.ensureQueryData(appDirectoryQueryOptions()),
      context.queryClient.ensureQueryData(
        managedDatabaseDirectoryQueryOptions()
      ),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Backup Settings") }] }),
  component: BackupSettingsRoute,
})

function BackupSettingsRoute() {
  const filters = Route.useSearch()
  const navigate = Route.useNavigate()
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
    <BackupSettingsPage filters={filters} onFiltersChange={updateFilters} />
  )
}

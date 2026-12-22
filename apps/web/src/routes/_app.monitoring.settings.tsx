import { createFileRoute } from "@tanstack/react-router"

import { MonitoringSettingsPage } from "@/components/monitoring/monitoring-settings-page"
import { pageTitle } from "@/lib/page-title"
import { uptimePreferencesQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/monitoring/settings")({
  loader: ({ context: { queryClient } }) =>
    queryClient.ensureQueryData(uptimePreferencesQueryOptions()),
  head: () => ({ meta: [{ title: pageTitle("Monitoring Settings") }] }),
  component: MonitoringSettingsPage,
})

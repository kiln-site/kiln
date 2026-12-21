import { createFileRoute } from "@tanstack/react-router"

import { KilnSettingsPage } from "@/components/kiln/kiln-settings-page"
import { pageTitle } from "@/lib/page-title"
import {
  kilnInstallationIdQueryOptions,
  kilnSettingsQueryOptions,
} from "@/lib/query-options"

export const Route = createFileRoute("/_app/kiln/settings")({
  // Hearth database reads, so the first HTML can include every row. Nothing
  // is returned: what a loader returns is sent to the browser.
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(kilnSettingsQueryOptions()),
      context.queryClient.ensureQueryData(kilnInstallationIdQueryOptions()),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Kiln Settings") }] }),
  component: KilnSettingsPage,
})

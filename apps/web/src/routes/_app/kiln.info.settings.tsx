import { createFileRoute } from "@tanstack/react-router"

import { KilnSettingsPage } from "@/components/kiln/kiln-settings-page"
import { kilnSettingsCollectionOptions } from "@/lib/collections/kiln-settings"
import { pageTitle } from "@/lib/page-title"
import { kilnInstallationIdQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/kiln/info/settings")({
  // Hearth database reads, so the first HTML can include every row. Nothing
  // is returned: what a loader returns is sent to the browser.
  loader: async ({ context }) => {
    await Promise.all([
      context.dbClient.collection(kilnSettingsCollectionOptions).preload(),
      context.queryClient.ensureQueryData(kilnInstallationIdQueryOptions()),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Kiln Settings") }] }),
  component: KilnSettingsPage,
})

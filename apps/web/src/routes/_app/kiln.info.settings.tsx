import { createFileRoute } from "@tanstack/react-router"

import { KilnSettingsPage } from "@/components/kiln/kiln-settings-page"
import { pageTitle } from "@/lib/page-title"
import { kilnSettingsQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/kiln/info/settings")({
  // What each Relay has is read by the page: one that's slow to answer
  // mustn't hold the page back.
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(kilnSettingsQueryOptions()),
  head: () => ({ meta: [{ title: pageTitle("Kiln Settings") }] }),
  component: KilnSettingsPage,
})

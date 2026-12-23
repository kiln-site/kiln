import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import { KilnSettingsPage } from "@/components/kiln/kiln-settings-page"
import { pageTitle } from "@/lib/page-title"
import {
  kilnInstallationIdQueryOptions,
  kilnSettingsQueryOptions,
  logDrainQueryOptions,
} from "@/lib/query-options"

export const Route = createFileRoute("/_app/kiln/settings")({
  // An App to set up as the log drain, as its own page links here.
  validateSearch: z.object({
    logDrain: z.string().max(64).optional(),
  }),
  // Hearth database reads, so the first HTML can include every row. Nothing
  // is returned: what a loader returns is sent to the browser.
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(kilnSettingsQueryOptions()),
      context.queryClient.ensureQueryData(kilnInstallationIdQueryOptions()),
      context.queryClient.ensureQueryData(logDrainQueryOptions()),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Kiln Settings") }] }),
  component: KilnSettingsPage,
})

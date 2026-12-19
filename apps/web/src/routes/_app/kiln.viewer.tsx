import { createFileRoute } from "@tanstack/react-router"

import { KilnViewerPage } from "@/components/kiln/kiln-viewer-page"
import { kilnPlatformQueryOptions } from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/viewer")({
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(kilnPlatformQueryOptions()),
  component: KilnViewerPage,
  head: () => ({ meta: [{ title: pageTitle("Kiln Viewer") }] }),
})

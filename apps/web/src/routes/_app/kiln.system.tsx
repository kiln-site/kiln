import { createFileRoute } from "@tanstack/react-router"

import { KilnInfoPage } from "@/components/kiln/kiln-info-page"
import { kilnPlatformQueryOptions } from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/system")({
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(kilnPlatformQueryOptions()),
  component: KilnInfoPage,
  head: () => ({ meta: [{ title: pageTitle("System") }] }),
})

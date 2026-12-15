import { createFileRoute } from "@tanstack/react-router"

import { KilnInfoLayout } from "@/components/kiln/kiln-info-layout"

export const Route = createFileRoute("/_app/kiln/info")({
  component: KilnInfoLayout,
})

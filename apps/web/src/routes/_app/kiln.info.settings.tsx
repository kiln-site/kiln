import { createFileRoute } from "@tanstack/react-router"
import { Settings2 } from "lucide-react"

import { KilnInfoPlaceholder } from "@/components/kiln/kiln-info-layout"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/settings")({
  head: () => ({ meta: [{ title: pageTitle("Kiln Settings") }] }),
  component: KilnSettingsRoute,
})

function KilnSettingsRoute() {
  return (
    <KilnInfoPlaceholder
      title="Settings"
      description="Settings for the whole of Kiln will live here."
      icon={Settings2}
    />
  )
}

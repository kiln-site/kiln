import { createFileRoute } from "@tanstack/react-router"
import { BellRing } from "lucide-react"

import { KilnInfoPlaceholder } from "@/components/kiln/kiln-info-layout"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/alerts")({
  head: () => ({ meta: [{ title: pageTitle("Kiln Alerts") }] }),
  component: KilnAlertsRoute,
})

function KilnAlertsRoute() {
  return (
    <KilnInfoPlaceholder
      title="Alerts"
      description="The alerts Kiln raises, and where it sends them, will live here."
      icon={BellRing}
    />
  )
}

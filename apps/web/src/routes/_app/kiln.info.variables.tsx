import { createFileRoute } from "@tanstack/react-router"
import { Variable } from "lucide-react"

import { KilnInfoPlaceholder } from "@/components/kiln/kiln-info-layout"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/variables")({
  head: () => ({ meta: [{ title: pageTitle("Kiln Variables") }] }),
  component: KilnVariablesRoute,
})

function KilnVariablesRoute() {
  return (
    <KilnInfoPlaceholder
      title="Variables"
      description="Kiln's variables will live here."
      icon={Variable}
    />
  )
}

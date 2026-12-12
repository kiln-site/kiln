import { createFileRoute } from "@tanstack/react-router"

import { VariablesPage } from "@/components/shared-values"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/variables")({
  head: () => ({ meta: [{ title: pageTitle("Kiln Variables") }] }),
  component: VariablesPage,
})

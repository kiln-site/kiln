import { createFileRoute } from "@tanstack/react-router"

import { VariablesPage } from "@/components/variables-page"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/variables")({
  head: () => ({ meta: [{ title: pageTitle("Variables") }] }),
  component: VariablesPage,
})

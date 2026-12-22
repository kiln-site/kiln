import { createFileRoute } from "@tanstack/react-router"

import { VariablesPage } from "@/components/variables-page"
import { variableTableQueryOptions } from "@/lib/query-options"
import { openWithQuery } from "@/lib/page-reads"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/variables")({
  loader: ({ context }) =>
    openWithQuery(context.queryClient, variableTableQueryOptions),
  head: () => ({ meta: [{ title: pageTitle("Variables") }] }),
  component: VariablesPage,
})

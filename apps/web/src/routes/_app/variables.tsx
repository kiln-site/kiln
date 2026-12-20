import { createFileRoute } from "@tanstack/react-router"

import { VariablesPage } from "@/components/variables-page"
import { valueLibraryQueryOptions } from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/variables")({
  loader: ({ context }) => {
    const loading = context.queryClient.prefetchQuery({
      ...valueLibraryQueryOptions,
      retry: false,
    })
    if (import.meta.env.SSR) return loading
  },
  head: () => ({ meta: [{ title: pageTitle("Variables") }] }),
  component: VariablesPage,
})

import { createFileRoute, redirect } from "@tanstack/react-router"
import { z } from "zod"

import { DATA_TABLE_SEARCH_MAX_LENGTH } from "@/lib/data-table-search"

// Databases are listed with every other instance now, filtered to their kind.
// Links here, an invitation's among them, keep working.
export const Route = createFileRoute("/_app/infra/databases")({
  validateSearch: z.object({
    invitation: z.uuid().optional(),
    search: z.string().max(DATA_TABLE_SEARCH_MAX_LENGTH).optional(),
  }),
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/infra/instances",
      search: { ...search, kind: "database" },
      replace: true,
    })
  },
})

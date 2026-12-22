import { Outlet, createFileRoute } from "@tanstack/react-router"

import { requireGlobalDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/monitoring")({
  beforeLoad: async ({ context }) => {
    await requireGlobalDestinationAccess(context.queryClient, "monitoring")
  },
  component: Outlet,
})

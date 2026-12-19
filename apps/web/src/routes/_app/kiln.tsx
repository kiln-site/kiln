import { Outlet, createFileRoute } from "@tanstack/react-router"

import { requireKilnAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/kiln")({
  beforeLoad: async ({ context }) => {
    await requireKilnAccess(context.queryClient)
  },
  component: Outlet,
})

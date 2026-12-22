import { createFileRoute } from "@tanstack/react-router"

import { MonitoringPage } from "@/components/monitoring/monitoring-layout"
import { requireGlobalDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/monitoring")({
  beforeLoad: async ({ context }) => {
    await requireGlobalDestinationAccess(context.queryClient, "monitoring")
  },
  component: MonitoringPage,
})

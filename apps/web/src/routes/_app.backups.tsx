import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import { BackupsRouteOutlet } from "@/components/backups-layout"
import {
  requireGlobalDestinationAccess,
  routeAccessCapabilities,
} from "@/lib/route-access"
import { canAccessBackups } from "@/lib/navigation-destinations"
import { appDestinationsQuery } from "@/lib/query-options"

const backupSearchSchema = z.object({
  kind: z.enum(["app", "database", "relay", "server"]).optional(),
  relay: z.string().max(120).optional(),
  search: z.string().max(160).optional(),
  server: z.string().max(120).optional(),
  volume: z.string().max(200).optional(),
  status: z.enum(["available", "active", "failed"]).optional(),
})

export const Route = createFileRoute("/_app/backups")({
  validateSearch: backupSearchSchema,
  beforeLoad: async ({ context, location }) => {
    // Owners can withdraw private keys even if they lost their last Relay.
    if (location.pathname.replace(/\/$/u, "") === "/backups/destinations") {
      const capabilities = await routeAccessCapabilities(context.queryClient)
      if (canAccessBackups(capabilities)) return
      const saved =
        await context.queryClient.ensureQueryData(appDestinationsQuery)
      if (saved.some((d) => d.relayScope !== "platform")) return
    }
    await requireGlobalDestinationAccess(context.queryClient, "backups")
  },
  component: BackupsRouteOutlet,
})

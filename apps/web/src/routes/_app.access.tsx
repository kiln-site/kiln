import { z } from "zod"
import { createFileRoute, redirect } from "@tanstack/react-router"
import { AccessPage } from "@/components/access-page"
import {
  canAccessDatabasePermission,
  canAccessInstancePermission,
  canAccessRelayPermission,
} from "@/lib/navigation-destinations"
import { preloadAdminUsers } from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"
import { requireGlobalDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/access")({
  validateSearch: z.object({
    tab: z.enum(["users", "presets"]).optional(),
    relayId: z.string().max(64).optional(),
    resourceType: z.enum(["relay", "instance", "database"]).optional(),
    resourceName: z.string().max(256).optional(),
    resourceId: z.string().max(64).optional(),
  }),
  beforeLoad: async ({ context, search }) => {
    const access = await requireGlobalDestinationAccess(
      context.queryClient,
      "access"
    )
    // A grant can disappear while the user still manages other resources.
    // Drop the selection before the panel reads the old scope again.
    const { relayId, resourceType, resourceId: id, tab } = search
    if (!relayId || !resourceType || !id)
      return { platformUsers: access.isPlatformAdmin && tab !== "presets" }
    const visible =
      resourceType === "relay"
        ? canAccessRelayPermission(access, relayId, "relay.read")
        : resourceType === "instance"
          ? canAccessInstancePermission(
              access,
              { relayId, id },
              "instance.read"
            )
          : canAccessDatabasePermission(
              access,
              { relayId, id },
              "database.read"
            )
    if (!visible)
      throw redirect({ to: "/access", search: { tab }, replace: true })
    return { platformUsers: false }
  },
  loader: ({ context }) => {
    if (context.platformUsers) return preloadAdminUsers(context.queryClient)
  },
  head: () => ({ meta: [{ title: pageTitle("Access") }] }),
  component: AccessPage,
})

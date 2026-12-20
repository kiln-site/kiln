import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import { AdminUsers } from "@/components/admin-users"
import { preloadAdminUsers } from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/users")({
  // The person whose dialog is open, so it can be linked to and survives a
  // reload.
  validateSearch: z.object({ user: z.string().min(1).max(36).optional() }),
  loader: ({ context }) => preloadAdminUsers(context.queryClient),
  head: () => ({ meta: [{ title: pageTitle("Kiln Users") }] }),
  component: KilnUsersRoute,
})

function KilnUsersRoute() {
  const { user } = Route.useSearch()
  const navigate = Route.useNavigate()
  const openUser = React.useCallback(
    (userId: string | null) =>
      void navigate({
        replace: !userId,
        search: { user: userId ?? undefined },
      }),
    [navigate]
  )
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col px-3 pt-3 pb-3 sm:px-5 sm:pb-5">
      <AdminUsers openUserId={user} onOpenUser={openUser} />
    </div>
  )
}

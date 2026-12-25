import { useSuspenseQuery } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import { instanceIdSchema } from "@workspace/contracts/instance-id"

import { WorkspacesAdminPage } from "@/components/workspaces/workspaces-admin-page"
import { WorkspacesPage } from "@/components/workspaces/workspaces-page"
import { pageTitle } from "@/lib/page-title"
import {
  accessCapabilitiesQueryOptions,
  myWorkspacesQueryOptions,
  workspaceDirectoryQueryOptions,
} from "@/lib/query-options"
import { routeAccessCapabilities } from "@/lib/route-access"

export const Route = createFileRoute("/_app/workspaces")({
  // The workspace an invitation's link is for; a bad one is ignored.
  validateSearch: (search): { invitation?: string | undefined } => ({
    invitation: instanceIdSchema.safeParse(search.invitation).data,
  }),
  loader: async ({ context: { queryClient } }) => {
    const { isPlatformAdmin } = await routeAccessCapabilities(queryClient)
    await Promise.all([
      queryClient.ensureQueryData(myWorkspacesQueryOptions()),
      isPlatformAdmin &&
        queryClient.prefetchQuery(workspaceDirectoryQueryOptions()),
    ])
  },
  head: () => ({ meta: [{ title: pageTitle("Workspaces") }] }),
  component: WorkspacesRoute,
})

// Every workspace for whoever runs this Kiln, and their own for anyone else.
function WorkspacesRoute() {
  const { data: runsKiln } = useSuspenseQuery({
    ...accessCapabilitiesQueryOptions(),
    select: ({ isPlatformAdmin }) => isPlatformAdmin,
  })
  return runsKiln ? <WorkspacesAdminPage /> : <WorkspacesPage />
}

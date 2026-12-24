import { createFileRoute } from "@tanstack/react-router"

import { WorkspacesAdminPage } from "@/components/workspaces/workspaces-admin-page"
import { pageTitle } from "@/lib/page-title"
import { workspaceDirectoryQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/kiln/workspaces")({
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(workspaceDirectoryQueryOptions()),
  head: () => ({ meta: [{ title: pageTitle("Kiln Workspaces") }] }),
  component: WorkspacesAdminPage,
})

import { createFileRoute } from "@tanstack/react-router"

import { WorkspaceSettingsPage } from "@/components/workspaces/workspace-settings-page"
import { pageTitle } from "@/lib/page-title"
import { myWorkspacesQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/settings/workspaces")({
  head: () => ({ meta: [{ title: pageTitle("Workspaces") }] }),
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(myWorkspacesQueryOptions()),
  component: WorkspaceSettingsPage,
})

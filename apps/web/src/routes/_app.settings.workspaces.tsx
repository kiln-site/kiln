import { createFileRoute } from "@tanstack/react-router"
import { instanceIdSchema } from "@workspace/contracts/instance-id"

import { WorkspaceSettingsPage } from "@/components/workspaces/workspace-settings-page"
import { pageTitle } from "@/lib/page-title"
import { myWorkspacesQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/settings/workspaces")({
  // The workspace an invitation's link is for; a bad one is ignored.
  validateSearch: (search): { invitation?: string | undefined } => ({
    invitation: instanceIdSchema.safeParse(search.invitation).data,
  }),
  head: () => ({ meta: [{ title: pageTitle("Workspaces") }] }),
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(myWorkspacesQueryOptions()),
  component: WorkspaceSettingsPage,
})

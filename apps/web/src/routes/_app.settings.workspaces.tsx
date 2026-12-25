import { createFileRoute } from "@tanstack/react-router"
import { instanceIdSchema } from "@workspace/contracts/instance-id"
import { z } from "zod"

import { WorkspaceSettingsPage } from "@/components/workspaces/workspace-settings-page"
import { pageTitle } from "@/lib/page-title"
import { myWorkspacesQueryOptions } from "@/lib/query-options"

export const Route = createFileRoute("/_app/settings/workspaces")({
  // The workspace an invitation's link is for; a bad one is ignored.
  validateSearch: z.object({
    invitation: instanceIdSchema.optional().catch(undefined),
  }),
  head: () => ({ meta: [{ title: pageTitle("Workspaces") }] }),
  loader: ({ context }) =>
    context.queryClient.ensureQueryData(myWorkspacesQueryOptions()),
  component: WorkspaceSettingsPage,
})

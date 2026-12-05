import { createFileRoute } from "@tanstack/react-router"

import { InstanceGroupDialog } from "@/components/instance-groups/group-page"
import { pageTitle } from "@/lib/page-title"
import {
  instanceGroupByIdQueryOptions,
  relaysQueryOptions,
} from "@/lib/query-options"
import { requireInfrastructureDestinationAccess } from "@/lib/route-access"

export const Route = createFileRoute("/_app/infra/groups/$groupId")({
  beforeLoad: async ({ context }) => {
    await requireInfrastructureDestinationAccess(
      context.queryClient,
      "/infra/groups"
    )
  },
  loader: async ({ context, params }) => {
    const [group] = await Promise.all([
      context.queryClient.ensureQueryData(
        instanceGroupByIdQueryOptions(params.groupId)
      ),
      context.queryClient.ensureQueryData(relaysQueryOptions()),
    ])
    return { name: group.name }
  },
  head: ({ loaderData }) => ({
    meta: [{ title: pageTitle(loaderData?.name ?? "Group") }],
  }),
  component: InstanceGroupRoute,
})

function InstanceGroupRoute() {
  const { groupId } = Route.useParams()
  const navigate = Route.useNavigate()
  return (
    <InstanceGroupDialog
      groupId={groupId}
      onClose={() =>
        void navigate({ search: (previous) => previous, to: "/infra/groups" })
      }
    />
  )
}

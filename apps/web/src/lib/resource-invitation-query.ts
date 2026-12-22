import { queryOptions, type QueryClient } from "@tanstack/react-query"
import {
  accessCapabilitiesQueryOptions,
  queryKeys,
  relayConnectionQueryOptions,
} from "@/lib/query-options"
import {
  getMyInvitations,
  type decideResourceInvitation,
} from "@/server/resource-access"

export type ResourceInvitation = Awaited<
  ReturnType<typeof getMyInvitations>
>[number]
export function myInvitationsQueryOptions() {
  return queryOptions({
    queryKey: ["my-resource-invitations"],
    queryFn: () => getMyInvitations(),
    staleTime: 5_000,
  })
}
export function invitationInfrastructureHref(
  invitation: Pick<ResourceInvitation, "id" | "scope">
) {
  const section =
    invitation.scope.resourceType === "instance"
      ? "servers"
      : invitation.scope.resourceType === "database"
        ? "databases"
        : "relays"
  return `/infra/${section}?invitation=${encodeURIComponent(invitation.id)}`
}

/** Refreshes what answering an invitation changed. */
export function settleResourceInvitationDecision(
  queryClient: QueryClient,
  invitationId: string,
  result: Awaited<ReturnType<typeof decideResourceInvitation>>
) {
  queryClient.setQueryData(
    myInvitationsQueryOptions().queryKey,
    (previous: Array<ResourceInvitation> | undefined) =>
      previous?.filter((item) => item.id !== invitationId)
  )
  void queryClient.invalidateQueries({
    queryKey: myInvitationsQueryOptions().queryKey,
  })
  void queryClient.invalidateQueries({
    queryKey: accessCapabilitiesQueryOptions().queryKey,
  })
  void queryClient.invalidateQueries({
    queryKey: ["resource-invitation", invitationId],
  })
  if (!result.accepted) return
  void queryClient.invalidateQueries({
    queryKey:
      result.scope.resourceType === "database"
        ? queryKeys.databases.directory
        : queryKeys.relays,
  })
  if (result.scope.resourceType === "instance")
    void queryClient.invalidateQueries({
      queryKey: relayConnectionQueryOptions(queryClient).queryKey,
    })
}

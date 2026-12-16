import { queryOptions } from "@tanstack/react-query"
import { getInstancePolicies } from "@/server/security-policies"

export const policyKey = ["security-policies"] as const
export function instancePolicyOptions(id: string) {
  return queryOptions({
    queryKey: [...policyKey, id],
    queryFn: () => getInstancePolicies({ data: id }),
    staleTime: 0,
  })
}

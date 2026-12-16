import { queryOptions } from "@tanstack/react-query"
import {
  getInstancePolicies,
  getSecurityPolicies,
} from "@/server/security-policies"

export const policyKey = ["security-policies"] as const
export const policyDirectoryOptions = () =>
  queryOptions({
    queryKey: [...policyKey, "directory"],
    queryFn: () => getSecurityPolicies(),
    staleTime: 5000,
  })

export function instancePolicyOptions(id: string) {
  return queryOptions({
    queryKey: [...policyKey, id],
    queryFn: () => getInstancePolicies({ data: id }),
    staleTime: 0,
  })
}

import { queryKeys } from "./query-options"
import { queryOptions } from "@tanstack/react-query"
import {
  getInstancePolicies,
  getSecurityPolicies,
} from "@/server/security-policies"

export const policyKey = queryKeys.securityPolicies.all
export const policyDirectoryOptions = () =>
  queryOptions({
    queryKey: queryKeys.securityPolicies.directory,
    queryFn: () => getSecurityPolicies(),
    staleTime: 5000,
  })

export function instancePolicyOptions(id: string) {
  return queryOptions({
    queryKey: [...queryKeys.securityPolicies.instances, id],
    queryFn: () => getInstancePolicies({ data: id }),
    staleTime: 0,
  })
}

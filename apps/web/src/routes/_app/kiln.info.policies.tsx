import { createFileRoute } from "@tanstack/react-router"
import { SecurityPoliciesPage } from "@/components/security-policies"
import { policyDirectoryOptions } from "@/lib/security-policy-queries"
import { tagsQuery } from "@/lib/query-options"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/policies")({
  loader: ({ context }) =>
    Promise.all([
      context.queryClient.prefetchQuery(policyDirectoryOptions()),
      context.queryClient.ensureQueryData(tagsQuery),
    ]).then(() => undefined),
  head: () => ({ meta: [{ title: pageTitle("Kiln Policies") }] }),
  component: SecurityPoliciesPage,
})

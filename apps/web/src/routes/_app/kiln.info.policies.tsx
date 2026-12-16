import { createFileRoute } from "@tanstack/react-router"
import { SecurityPoliciesPage } from "@/components/security-policies"
import { policyDirectoryOptions } from "@/lib/security-policy-queries"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/policies")({
  loader: ({ context }) =>
    context.queryClient.prefetchQuery(policyDirectoryOptions()),
  head: () => ({ meta: [{ title: pageTitle("Kiln Policies") }] }),
  component: SecurityPoliciesPage,
})

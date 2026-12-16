import { createFileRoute } from "@tanstack/react-router"
import { SecurityPoliciesPage } from "@/components/security-policies"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/policies")({
  head: () => ({ meta: [{ title: pageTitle("Kiln Policies") }] }),
  component: SecurityPoliciesPage,
})

import { createFileRoute } from "@tanstack/react-router"
import { Users } from "lucide-react"

import { KilnInfoPlaceholder } from "@/components/kiln/kiln-info-layout"
import { pageTitle } from "@/lib/page-title"

export const Route = createFileRoute("/_app/kiln/info/users")({
  head: () => ({ meta: [{ title: pageTitle("Kiln Users") }] }),
  component: KilnUsersRoute,
})

function KilnUsersRoute() {
  return (
    <KilnInfoPlaceholder
      title="Users"
      description="Who can sign in to Kiln, and what each person can do, will live here."
      icon={Users}
    />
  )
}

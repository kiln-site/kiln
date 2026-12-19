import { useState } from "react"
import { Link } from "@tanstack/react-router"
import { useSuspenseQuery } from "@tanstack/react-query"

import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"

import { useChangeAdminView } from "@/components/admin-view-change"
import { usePersonalView } from "@/components/use-personal-view"
import { recoverPromise } from "@/effect/promise"
import { accessCapabilitiesQueryOptions } from "@/lib/query-options"

function ShowEverything() {
  const { data: userId } = useSuspenseQuery({
    ...accessCapabilitiesQueryOptions(),
    select: ({ user }) => user.id,
  })
  const applyView = useChangeAdminView()
  const [pending, setPending] = useState(false)
  const showAll = async () => {
    setPending(true)
    await recoverPromise(
      () => applyView(userId, false),
      () => {
        showToast({ type: "error", message: "Could not switch views" })
      }
    )
    setPending(false)
  }
  return (
    <Button size="sm" disabled={pending} onClick={showAll}>
      Turn off Personal view
    </Button>
  )
}

export function PersonalViewRecovery() {
  return (
    <div className="m-auto max-w-md space-y-3 px-5 text-center">
      <h2 className="text-lg font-semibold">Unavailable in Personal view</h2>
      <p className="text-sm text-muted-foreground">
        This page may be outside your personal access. Turn off Personal view to
        try again as a platform admin.
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <ShowEverything />
        <Button asChild variant="outline" size="sm">
          <Link to="/dashboard">Dashboard</Link>
        </Button>
      </div>
    </div>
  )
}

export function PersonalActivityNotice() {
  const personal = usePersonalView()
  if (!personal) return null
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card/45 px-3 py-2 text-sm text-muted-foreground">
      Personal view shows only activity on resources you own or have access to.
      <ShowEverything />
    </div>
  )
}

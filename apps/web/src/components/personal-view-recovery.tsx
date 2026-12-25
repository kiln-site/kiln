import { useState, type ReactNode } from "react"
import { getRouteApi, Link } from "@tanstack/react-router"

import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { useChangeAdminView } from "@/components/admin-view-change"
import { usePersonalView } from "@/components/use-personal-view"
import { recoverPromise } from "@/effect/promise"

const app = getRouteApi("/_app")

function ShowEverything() {
  const userId = app.useRouteContext({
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

/** Says what Personal view leaves off a page that's still useful in it. */
export function PersonalViewNotice({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  const personal = usePersonalView()
  if (!personal) return null
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card/45 px-3 py-2 text-sm text-muted-foreground",
        className
      )}
    >
      {children}
      <ShowEverything />
    </div>
  )
}

import { useState } from "react"
import { Matches, useRouterState } from "@tanstack/react-router"
import type { RouterState } from "@tanstack/react-router"

import type { AuthenticatedUser } from "@/lib/auth-session"
import { AdminViewChange } from "@/components/admin-view-change"
import { AppDocument } from "@/components/app-document"
import { AppRouterErrorBoundary } from "@/components/app-error-page"
import { AppFrame } from "@/components/app-frame"
import { PageTimingMonitor } from "@/components/page-timing-monitor"
import { ServiceWorker } from "@/components/service-worker"
import { useFollowActiveAccount } from "@/components/use-follow-active-account"

export function AppRouterApplication() {
  const usesAppFrame = useRouterState({
    select: (state) => state.matches.some((match) => match.routeId === "/_app"),
  })

  const change = useState(false)
  const user = useRouterState({ select: selectSignedInUser })

  return (
    <AppDocument>
      {user ? <ActiveAccountFollower user={user} changing={change[0]} /> : null}
      <PageTimingMonitor />
      <ServiceWorker />
      <AppRouterErrorBoundary>
        {usesAppFrame ? (
          <AdminViewChange.Provider value={change}>
            <AppFrame>
              <Matches />
            </AppFrame>
          </AdminViewChange.Provider>
        ) : (
          <Matches />
        )}
      </AppRouterErrorBoundary>
    </AppDocument>
  )
}

type AccountView = Pick<AuthenticatedUser, "id" | "adminView">

// Any page loaded for a signed-in user names that user in its route context.
function selectSignedInUser(state: RouterState) {
  const context = state.matches.at(-1)?.context as
    | { user?: AccountView | null }
    | undefined
  return context?.user
    ? { id: context.user.id, adminView: context.user.adminView }
    : null
}

/** Keeps this tab acting only as the account it renders. */
function ActiveAccountFollower({
  user,
  changing,
}: {
  user: AccountView
  changing: boolean
}) {
  useFollowActiveAccount(
    user.id,
    changing ? undefined : Boolean(user.adminView)
  )
  return null
}

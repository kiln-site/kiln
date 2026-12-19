import { RememberInstance } from "@/lib/recent-instances"
import { isAccountEnabled, isAccountVerified } from "@/lib/account-policy"
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router"

import { AppNotFoundPage } from "@/components/app-error-page"
import { UserDialogHost } from "@/components/user-dialog-host"
import {
  accessCapabilitiesQueryOptions,
  authStateQueryOptions,
} from "@/lib/query-options"
import { loadAppFrame } from "@/lib/load-app-frame"

export const Route = createFileRoute("/_app")({
  staleTime: Infinity,
  beforeLoad: async ({ context, location }) => {
    const { user } = await context.queryClient.ensureQueryData(
      authStateQueryOptions()
    )
    if (!user) {
      throw redirect({
        to: "/",
        search: { redirect: location.href },
      })
    }
    if (!isAccountEnabled(user) || !isAccountVerified(user)) {
      throw redirect({
        to: "/account-status",
        search: { redirect: location.href },
      })
    }
    await context.queryClient.ensureQueryData(accessCapabilitiesQueryOptions())
    return { user }
  },
  loader: ({ context }) => loadAppFrame(context.queryClient),
  component: AuthenticatedApp,
  notFoundComponent: AppNotFoundPage,
})

function AuthenticatedApp() {
  const { user } = Route.useRouteContext()
  return (
    <UserDialogHost>
      <RememberInstance userId={user.id} />
      <Outlet />
    </UserDialogHost>
  )
}

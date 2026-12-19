import { LoaderCircle } from "lucide-react"
import { useChangingAdminView } from "@/components/admin-view-change"
import { isAccountEnabled, isAccountVerified } from "@/lib/account-policy"
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router"

import { AppNotFoundPage } from "@/components/app-error-page"
import { UserDialogHost } from "@/components/user-dialog-host"
import {
  accessCapabilitiesQueryOptions,
  appDirectoryQueryOptions,
  iconIndexQueryOptions,
  authStateQueryOptions,
  instanceFavoritesQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverNavigationQueryOptions,
  uiPreferencesQueryOptions,
} from "@/lib/query-options"

import { isKilnPage, kilnDocument } from "@/lib/admin-view"
import { RememberPage } from "@/lib/recent-pages"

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
    // Cross the workspace boundary with a fresh cache, before any of
    // the destination's loaders (including preloads) can run.
    if (
      user.adminView &&
      typeof window !== "undefined" &&
      isKilnPage(location.pathname) !== kilnDocument
    ) {
      throw redirect({ href: location.href, reloadDocument: true })
    }
    await context.queryClient.ensureQueryData(accessCapabilitiesQueryOptions())
    return { user }
  },
  // The sidebar and command menu list and count what the user can reach
  // from Hearth's own records. Load them with the frame so it renders
  // complete in the first HTML, without asking any Relay. Game servers can
  // number in the thousands, so the frame loads only the one it opens and
  // their count; the picker loads the rest when opened.
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient
        .ensureQueryData(uiPreferencesQueryOptions())
        .then((preferences) =>
          context.queryClient.ensureQueryData(
            serverNavigationQueryOptions({
              selectedServerId: preferences.selectedInstance,
            })
          )
        ),
      context.queryClient.ensureQueryData(appDirectoryQueryOptions()),
      context.queryClient.ensureQueryData(
        managedDatabaseDirectoryQueryOptions()
      ),
      context.queryClient.ensureQueryData(relaysQueryOptions()),
      // Stars render with their rows instead of popping in afterwards.
      context.queryClient.ensureQueryData(instanceFavoritesQueryOptions()),
      // Icons too, so no kind icon shows first and is swapped out. They're
      // only decoration, so failing to load them never fails the page.
      context.queryClient.prefetchQuery(iconIndexQueryOptions()),
    ])
  },
  component: AuthenticatedApp,
  notFoundComponent: AppNotFoundPage,
})

function AuthenticatedApp() {
  const { user } = Route.useRouteContext()
  if (useChangingAdminView()) {
    return (
      <div className="grid flex-1 place-items-center" role="status">
        <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
        <span className="sr-only">Switching views</span>
      </div>
    )
  }
  return (
    <UserDialogHost>
      <RememberPage userId={user.id} />
      <Outlet />
    </UserDialogHost>
  )
}

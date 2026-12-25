import { isAccountEnabled, isAccountVerified } from "@/lib/account-policy"
import { createServerOnlyFn } from "@tanstack/react-start"
import { currentRealtimeCursor } from "@/lib/realtime-source.server"
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router"

import { PersonalViewRecovery } from "@/components/personal-view-recovery"
import { AppNotFoundPage } from "@/components/app-error-page"
import { IdentityDialogHost } from "@/components/identity-dialog-host"
import {
  accessCapabilitiesQueryOptions,
  appDirectoryQueryOptions,
  iconIndexQueryOptions,
  authStateQueryOptions,
  instanceFavoritesQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverNavigationQueryOptions,
  serverDirectoryQueryOptions,
  uiPreferencesQueryOptions,
} from "@/lib/query-options"

import { isKilnPage, kilnDocument } from "@/lib/admin-view"
import { RememberPage } from "@/lib/recent-pages"

const renderCursor = createServerOnlyFn(() => currentRealtimeCursor())

export const Route = createFileRoute("/_app")({
  staleTime: Infinity,
  beforeLoad: async ({ context, location }) => {
    const cursor = import.meta.env.SSR ? renderCursor() : null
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
    return { user, cursor }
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
        .then(async (preferences) => {
          // A child loader (e.g. Backup Runs) may already be loading the
          // full directory. useServerNavigation reads it directly on hydration.
          if (import.meta.env.SSR) {
            const full = serverDirectoryQueryOptions()
            const directory = context.queryClient.getQueryState(full.queryKey)
            if (directory?.fetchStatus === "fetching") {
              await context.queryClient.prefetchQuery(full)
            }
            if (context.queryClient.getQueryData(full.queryKey)) return
          }
          return context.queryClient.ensureQueryData(
            serverNavigationQueryOptions({
              selectedServerId: preferences.selectedInstance,
            })
          )
        }),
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
    return context.cursor
  },
  component: AuthenticatedApp,
  notFoundComponent: ({ data }) =>
    data === "personal-view" ? <PersonalViewRecovery /> : <AppNotFoundPage />,
})

function AuthenticatedApp() {
  const { user } = Route.useRouteContext()
  return (
    <IdentityDialogHost>
      <RememberPage userId={user.id} />
      <Outlet />
    </IdentityDialogHost>
  )
}

import type { QueryClient } from "@tanstack/react-query"
import {
  appDirectoryQueryOptions,
  iconIndexQueryOptions,
  instanceFavoritesQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverNavigationQueryOptions,
  uiPreferencesQueryOptions,
} from "@/lib/query-options"

// The sidebar and command menu list and count what the user can reach
// from Hearth's own records. Load them with the frame so it renders
// complete in the first HTML, without asking any Relay. Game servers can
// number in the thousands, so the frame loads only the one it opens and
// their count; the picker loads the rest when opened.
export async function loadAppFrame(queryClient: QueryClient) {
  await Promise.all([
    queryClient
      .ensureQueryData(uiPreferencesQueryOptions())
      .then((preferences) =>
        queryClient.ensureQueryData(
          serverNavigationQueryOptions({
            selectedServerId: preferences.selectedInstance,
          })
        )
      ),
    queryClient.ensureQueryData(appDirectoryQueryOptions()),
    queryClient.ensureQueryData(managedDatabaseDirectoryQueryOptions()),
    queryClient.ensureQueryData(relaysQueryOptions()),
    // Stars render with their rows instead of popping in afterwards.
    queryClient.ensureQueryData(instanceFavoritesQueryOptions()),
    // Icons too, so no kind icon shows first and is swapped out. They're
    // only decoration, so failing to load them never fails the page.
    queryClient.prefetchQuery(iconIndexQueryOptions()),
  ])
}

import { collectionOptions } from "@tanstack/react-db"
import type { QueryClient } from "@tanstack/react-query"
import { queryCollectionOptions } from "@tanstack/query-db-collection"

import { queryKeys } from "@/lib/query-options"
import { getKilnSettings } from "@/server/kiln-settings"

/**
 * Kiln's settings, one row each, as the installation's settings table and
 * the Relays' answers have them. Read again whenever Hearth says one
 * changed, so a row someone else saved shows at once.
 */
export const kilnSettingsCollectionOptions = collectionOptions(
  "hearth-kiln-settings",
  (client) =>
    queryCollectionOptions({
      id: "hearth-kiln-settings",
      getKey: (setting) => setting.name,
      queryClient: client.requireDependency<QueryClient>("queryClient"),
      queryFn: () => getKilnSettings(),
      queryKey: queryKeys.kilnSettings.rows,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
    })
)

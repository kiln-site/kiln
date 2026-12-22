import type { QueryClient } from "@tanstack/react-query"

import type { PreloadableCollection } from "@/lib/db"
import {
  appDirectoryQueryOptions,
  managedDatabaseDirectoryQueryOptions,
  relaysQueryOptions,
  serverDirectoryQueryOptions,
} from "@/lib/query-options"

const loadRows = {
  apps: (client) => client.ensureQueryData(appDirectoryQueryOptions()),
  databases: (client) =>
    client.ensureQueryData(managedDatabaseDirectoryQueryOptions()),
  relays: (client) => client.ensureQueryData(relaysQueryOptions()),
  servers: (client) => client.ensureQueryData(serverDirectoryQueryOptions()),
} satisfies Record<
  PreloadableCollection,
  (client: QueryClient) => Promise<unknown>
>

/**
 * Loads collections for a route's loader. The rows come from their queries
 * while TanStack DB downloads, if no page has needed it yet. A live query over
 * a collection that hasn't started suspends, which holds the page back.
 */
export async function preloadCollections(
  queryClient: QueryClient,
  ...names: Array<PreloadableCollection>
) {
  const [{ startCollections }] = await Promise.all([
    import("@/lib/db"),
    ...names.map((name) => loadRows[name](queryClient)),
  ])
  await startCollections(queryClient, names)
}

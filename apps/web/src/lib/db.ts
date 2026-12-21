import {
  DbClient,
  useLiveSuspenseQuery as useLiveSuspenseQueryIn,
  type Context,
  type LiveQueryCollectionConfig,
} from "@tanstack/react-db"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"

import {
  infraAppsCollectionOptions,
  infraDatabasesCollectionOptions,
  infraServersCollectionOptions,
} from "@/lib/collections/infra-directories"
import { relaysCollectionOptions } from "@/lib/collections/relays"

// TanStack DB is a sizeable download that few pages need, so only pages that
// read collections may import this. Loaders go through `preloadCollections`,
// and what every page shows reads queries instead.

const clients = new WeakMap<QueryClient, DbClient>()

/** The DB client over a query client: one per request, and one per tab. */
export function getDbClient(queryClient: QueryClient) {
  let client = clients.get(queryClient)
  if (!client) {
    client = new DbClient({ queryClient })
    clients.set(queryClient, client)
  }
  return client
}

const preloads = {
  apps: (client) => client.collection(infraAppsCollectionOptions).preload(),
  databases: (client) =>
    client.collection(infraDatabasesCollectionOptions).preload(),
  relays: (client) => client.collection(relaysCollectionOptions).preload(),
  servers: (client) =>
    client.collection(infraServersCollectionOptions).preload(),
} satisfies Record<string, (client: DbClient) => Promise<void>>

export type PreloadableCollection = keyof typeof preloads

/** Starts collections, so live queries over them have rows at once. */
export async function startCollections(
  queryClient: QueryClient,
  names: ReadonlyArray<PreloadableCollection>
) {
  const client = getDbClient(queryClient)
  await Promise.all(names.map((name) => preloads[name](client)))
}

/** TanStack DB's hook, over this page's client. */
export function useLiveSuspenseQuery<TContext extends Context>({
  query,
}: Pick<LiveQueryCollectionConfig<TContext>, "query">) {
  return useLiveSuspenseQueryIn({
    client: getDbClient(useQueryClient()),
    query,
  })
}

import type { QueryClient } from "@tanstack/react-query"
import type { AnyRouter } from "@tanstack/react-router"
import { routerWithDbClient } from "@tanstack/react-router-with-db"

import { getDbClient } from "@/lib/db"

/**
 * Lets a request's pages render live queries, and stops its collections once
 * the page is sent. The browser rebuilds the collections from the queries
 * under them, which the page carries anyway, so their rows are not sent again
 * and pages without collections need none of this.
 */
export function renderCollections(router: AnyRouter, queryClient: QueryClient) {
  const { options } = routerWithDbClient(router, getDbClient(queryClient))
  const { dehydrate } = options
  options.dehydrate = async () => ({
    ...(await dehydrate?.()),
    dbStream: undefined,
    dehydratedDbClient: undefined,
  })
}

import {
  notifyManager,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"

import { forkPromise, recoverPromise } from "@/effect/promise"
import { refreshBackupRuns } from "@/lib/hearth-realtime"
import { queryKeys } from "@/lib/query-options"

export interface AccessRefreshOptions {
  /**
   * Reads another part of Hearth keeps current on its own, such as the fleet
   * the realtime stream rereads authoritatively. The refresh leaves them be.
   */
  skip?: (query: Query) => boolean
  /**
   * Runs once the viewer's own session and capabilities are reread and every
   * other read is marked stale, before shown reads refetch. Revalidate routes
   * here: a page the viewer can no longer open leaves before its reads fail.
   * A failure is logged and the refresh goes on.
   */
  beforeRefetch?: () => Promise<void> | void
}

// What the viewer is and may do. Route guards read these, so they are
// reread first, shown or not.
const viewerQueryKeys: ReadonlyArray<QueryKey> = [
  queryKeys.auth.state,
  queryKeys.access.capabilities,
]

/**
 * Rereads everything the viewer's grants decide after they change: a grant
 * added or revoked, or a different view of the same account. Shown reads
 * refetch in place, so rows appear and disappear without unmounting a page
 * or clearing a cache; other cached reads, query collections' included, are
 * marked stale and reread when next shown. A read already in flight started
 * under the old grants: it is replaced, and whoever waits on it gets the new
 * answer instead.
 */
export async function refreshAccessQueries(
  queryClient: QueryClient,
  { beforeRefetch, skip }: AccessRefreshOptions = {}
): Promise<void> {
  const included = (query: Query) => !skip?.(query)
  restartReads(queryClient, included)
  await queryClient.invalidateQueries({
    predicate: included,
    refetchType: "none",
  })
  await queryClient.refetchQueries(
    { predicate: (query) => included(query) && isViewerQuery(query) },
    { cancelRefetch: false, throwOnError: true }
  )
  if (beforeRefetch) {
    await recoverPromise(
      async () => {
        await beforeRefetch()
      },
      (cause) => {
        console.warn("[Kiln access] Revalidation after access change failed", {
          cause,
        })
      }
    )
  }
  await Promise.all([
    // A read the revalidation already repeated is no longer invalidated.
    queryClient.refetchQueries(
      {
        predicate: (query) =>
          included(query) &&
          query.state.isInvalidated &&
          !isViewerQuery(query) &&
          !isBackupRuns(query),
        type: "active",
      },
      { cancelRefetch: false }
    ),
    // Shown run lists restart at their first page rather than rereading
    // every page they had loaded. Like any shown read, one the viewer can no
    // longer open fails alone.
    recoverPromise(
      () => refreshBackupRuns(queryClient, undefined, included),
      (cause) => {
        console.warn("[Kiln access] Could not reread backup runs", { cause })
      }
    ),
  ])
}

/**
 * Replaces every read in flight. Cancelling one silently and starting it
 * again in the same tick hands its waiters, a route loader included, the new
 * read instead of rejecting them.
 */
function restartReads(
  queryClient: QueryClient,
  included: (query: Query) => boolean
): void {
  const reads = queryClient
    .getQueryCache()
    .findAll({ fetchStatus: "fetching", predicate: included })
    // Loading the next page of a list: it is reread with the list.
    .filter((query) => !query.state.fetchMeta?.fetchMore)
  notifyManager.batch(() => {
    for (const query of reads) {
      void query.cancel({ silent: true })
      // Started here, in the same tick, not inside the fork: the cancelled
      // read hands its waiters over only to a read already running.
      const read = query.fetch()
      forkPromise(() => read)
    }
  })
}

function isViewerQuery(query: Query): boolean {
  return viewerQueryKeys.some((key) => sameKey(key, query.queryKey))
}

function isBackupRuns(query: Query): boolean {
  return query.queryKey[0] === "backups" && query.queryKey[1] === "runs"
}

function sameKey(left: QueryKey, right: QueryKey): boolean {
  return (
    left.length === right.length &&
    left.every((part, index) => part === right[index])
  )
}

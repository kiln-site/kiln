import {
  notifyManager,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"

import { forkPromise, recoverPromise } from "@/effect/promise"
import { restartShownActivity } from "@/lib/activity-cache"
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

// These reads are already filtered for the caller and don't depend on
// a particular open resource. Start them with the session read so a table
// doesn't wait for the router or for a Relay to answer.
const directoryKeys: ReadonlyArray<QueryKey> = [
  queryKeys.servers.directory,
  queryKeys.apps.directory,
  queryKeys.databases.directory,
  queryKeys.relays,
  queryKeys.tunnels,
  queryKeys.schedules.all,
  queryKeys.instanceGroups.list,
]

function isDirectory(query: Query) {
  return (
    query.queryKey[0] === "activity" ||
    directoryKeys.some((key) => sameKey(key, query.queryKey))
  )
}

/**
 * Rereads everything the viewer's grants decide after they change: a grant
 * added or revoked, or a different view of the same account. Shown reads
 * refetch in place, so rows appear and disappear without unmounting a page.
 * Discard unused answers so revisiting a page cannot flash revoked rows.
 * Replace reads that started under old grants so their callers receive
 * the new answer, including loaders waiting for an initial result.
 */
export async function refreshAccessQueries(
  queryClient: QueryClient,
  { beforeRefetch, skip }: AccessRefreshOptions = {}
): Promise<void> {
  const included = (query: Query) => !skip?.(query)
  // ensureQueryData accepts stale data. Discard idle answers without
  // observers, including hydrated reads that have no query function yet.
  // Keep query-backed collections and loaders waiting on a first read.
  queryClient.removeQueries({
    predicate: (query) =>
      included(query) &&
      query.getObserversCount() === 0 &&
      query.state.fetchStatus === "idle" &&
      (!isViewerQuery(query) || !query.options.queryFn),
  })
  restartReads(queryClient, included)
  await queryClient.invalidateQueries({
    predicate: included,
    refetchType: "none",
  })
  const directories = queryClient.refetchQueries(
    {
      type: "active",
      predicate: (query) => included(query) && isDirectory(query),
    },
    { cancelRefetch: false }
  )
  // A refetch passes Activity's lists over, as they're kept current on their
  // own. What they have may be hidden from the viewer now.
  const activity = recoverPromise(
    () => restartShownActivity(queryClient, included),
    (cause) => {
      console.warn("[Kiln access] Could not reread activity", { cause })
    }
  )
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
    activity,
    directories,
    // A read the revalidation already repeated is no longer invalidated.
    queryClient.refetchQueries(
      {
        predicate: (query) =>
          included(query) &&
          query.state.isInvalidated &&
          !isViewerQuery(query) &&
          !isDirectory(query) &&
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

  notifyManager.batch(() => {
    for (const query of reads) {
      // Restart from the first page under the new grants. A previous
      // cursor can point past rows that are now visible.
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

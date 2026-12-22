import {
  CancelledError,
  type FetchInfiniteQueryOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"

import { ensuringPromise, recoverPromise } from "@/effect/promise"

/** Restarts a paged list at its first page. */
export function restartInfiniteList<TPage, TKey extends QueryKey, TParam>(
  queryClient: QueryClient,
  options: FetchInfiniteQueryOptions<TPage, Error, TPage, TKey, TParam>,
  signal?: AbortSignal
): Promise<void> {
  return replaceInfiniteList(queryClient, options, 1, signal)
}

/**
 * Reads a paged list again as far as it's loaded, so whoever scrolled through
 * it keeps their place.
 */
export function rereadInfiniteList<TPage, TKey extends QueryKey, TParam>(
  queryClient: QueryClient,
  options: FetchInfiniteQueryOptions<TPage, Error, TPage, TKey, TParam>,
  signal?: AbortSignal
): Promise<void> {
  return replaceInfiniteList(queryClient, options, undefined, signal)
}

// The list stays marked stale until this read succeeds, so leaving the page or
// losing the connection can't pass old rows off as current. It's a read of the
// query like any other, so what changes the list meanwhile can wait for it.
async function replaceInfiniteList<TPage, TKey extends QueryKey, TParam>(
  queryClient: QueryClient,
  options: FetchInfiniteQueryOptions<TPage, Error, TPage, TKey, TParam>,
  /** As many as are loaded, unless it's given. */
  pages: number | undefined,
  signal: AbortSignal | undefined
): Promise<void> {
  const list = { exact: true, queryKey: options.queryKey }
  const cancel = () => queryClient.cancelQueries(list)
  signal?.throwIfAborted()
  await cancel()
  await queryClient.invalidateQueries({ ...list, refetchType: "none" })
  // The next page can have started loading meanwhile, and would stand in for
  // this read.
  const query = queryClient.getQueryCache().find(list)
  while (query?.state.fetchStatus === "fetching") await cancel()
  signal?.throwIfAborted()
  signal?.addEventListener("abort", cancel, { once: true })
  await ensuringPromise(
    () =>
      recoverPromise(
        () =>
          queryClient.fetchInfiniteQuery({
            ...options,
            pages,
            retry: false,
            staleTime: 0,
          } as typeof options),
        (cause) => {
          // A newer restart took over, or nobody shows the list anymore.
          if (!(cause instanceof CancelledError)) throw cause
        }
      ),
    () => signal?.removeEventListener("abort", cancel)
  )
}

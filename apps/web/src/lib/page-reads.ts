import type {
  FetchInfiniteQueryOptions,
  FetchQueryOptions,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query"

/**
 * How long a click stays on the page it's leaving while the next page's first
 * rows load. Long enough for a normal read, so the page opens complete;
 * short enough that a slow one opens the page in its loading state instead of
 * looking like the click did nothing.
 */
const clickPatienceMs = 400

/**
 * Waits for what a page opens with. The server waits for all of it, so the
 * first HTML is complete. A click waits only briefly, then the page opens and
 * its own observers show what's still loading.
 */
export function openWith(read: Promise<unknown>): Promise<unknown> {
  if (import.meta.env.SSR) return read
  return Promise.race([
    read,
    new Promise<void>((resolve) => setTimeout(resolve, clickPatienceMs)),
  ])
}

/** Opens a page with a query's data; what's already cached needs no wait. */
export function openWithQuery<TData, TKey extends QueryKey>(
  queryClient: QueryClient,
  options: FetchQueryOptions<TData, Error, TData, TKey>
): Promise<unknown> | undefined {
  const cached = queryClient.getQueryData(options.queryKey) !== undefined
  const read = queryClient.prefetchQuery({ ...options, retry: false })
  return cached ? undefined : openWith(read)
}

/**
 * As `openWithQuery`, for a list's first page. A list that's already loaded is
 * left to its mounted observer, since fetching it here reads all its pages.
 */
export function openWithInfiniteQuery<TPage, TKey extends QueryKey, TParam>(
  queryClient: QueryClient,
  options: FetchInfiniteQueryOptions<TPage, Error, TPage, TKey, TParam>
): Promise<unknown> | undefined {
  if (queryClient.getQueryData(options.queryKey) !== undefined) return
  return openWith(
    queryClient.prefetchInfiniteQuery({ ...options, retry: false })
  )
}

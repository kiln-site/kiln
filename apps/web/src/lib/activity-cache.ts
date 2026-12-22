import {
  replaceEqualDeep,
  type InfiniteData,
  type Query,
  type QueryClient,
} from "@tanstack/react-query"

import { ensuringPromise, recoverPromise } from "@/effect/promise"
import type { ActivityFilters } from "@/lib/activity-query"
import { restartInfiniteList } from "@/lib/infinite-list"
import {
  activityInfiniteQueryOptions,
  queryKeys,
  readActivityPage,
} from "@/lib/query-options"
import type { ActivityPage } from "@/server/activity"

/**
 * A page as a list holds it. `kept` names the Relays that were away when it
 * was last brought up to date, but whose events it has from before.
 */
type LoadedActivityPage = ActivityPage & {
  readonly kept?: ReadonlyArray<string>
}
export type ActivityPages = InfiniteData<LoadedActivityPage, string | null>

// What a list shown this long ago may be missing: a Relay records what
// browsers send it directly, such as console commands, without telling Hearth.
const activityStaleMs = 10_000

/** Restarts one list at its first page. */
export function restartActivity(
  queryClient: QueryClient,
  filters: ActivityFilters
): Promise<void> {
  return restartInfiniteList(queryClient, activityInfiniteQueryOptions(filters))
}

/**
 * Brings every cached list up to date with something new: one that's shown
 * reads its newest page, keeping what was scrolled through, and the others
 * are marked stale for when they're opened.
 */
export async function refreshActivity(
  queryClient: QueryClient,
  predicate?: (query: Query) => boolean
): Promise<void> {
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ["activity", "page"],
    ...(predicate ? { predicate } : {}),
  })
  await Promise.all(
    queries.map(async (query) => {
      if (query.getObserversCount() > 0) {
        return readNewestActivity(queryClient, query)
      }
      // A page being opened may be reading this list already. That read can
      // miss what's new, and finishing it would clear the mark.
      const list = { exact: true, queryKey: query.queryKey }
      await queryClient.cancelQueries(list)
      await queryClient.invalidateQueries({ ...list, refetchType: "none" })
    })
  )
}

/** Brings one shown list up to date, if it may have missed something. */
export async function refreshStaleActivity(
  queryClient: QueryClient,
  filters: ActivityFilters
): Promise<void> {
  const { queryKey } = activityInfiniteQueryOptions(filters)
  const query = queryClient.getQueryCache().find({ exact: true, queryKey })
  if (!query?.state.data) return
  if (
    query.state.isInvalidated ||
    Date.now() - query.state.dataUpdatedAt > activityStaleMs
  ) {
    await readNewestActivity(queryClient, query)
  }
}

/** Reads again the lists that were loaded without a Relay that's back. */
export function refreshActivityWithout(
  queryClient: QueryClient,
  relayId: string
): Promise<void> {
  return refreshActivity(queryClient, ({ state }) =>
    Boolean(
      (state.data as ActivityPages | undefined)?.pages.some(({ relays }) =>
        relays.some(({ id, unavailable }) => id === relayId && unavailable)
      )
    )
  )
}

const refreshes = new WeakMap<Query, { again: boolean; done: Promise<void> }>()

// One read of a list at a time, so an older answer can't land on a newer one.
// What happens meanwhile is read once more after it, however much that is.
function readNewestActivity(
  queryClient: QueryClient,
  query: Query
): Promise<void> {
  const running = refreshes.get(query)
  if (running) {
    running.again = true
    return running.done
  }
  const filters = query.queryKey[2] as ActivityFilters
  const firstPage = () =>
    (query.state.data as ActivityPages | undefined)?.pages[0]
  const refresh = { again: true, done: Promise.resolve() }
  const read = async () => {
    while (refresh.again) {
      refresh.again = false
      const before = firstPage()
      const newest = await readActivityPage(filters, null)
      // A read under way, of the first page or the next, would write over this.
      while (query.state.fetchStatus === "fetching") {
        await recoverPromise(
          () => query.fetch(),
          () => undefined
        )
      }
      if (firstPage() !== before) {
        // It started again meanwhile, perhaps from something newer.
        refresh.again = true
        continue
      }
      queryClient.setQueryData<ActivityPages>(
        queryKeys.activity.page(filters),
        (current) => withNewestActivity(current, newest)
      )
    }
  }
  refresh.done = ensuringPromise(read, () => {
    refreshes.delete(query)
  })
  refreshes.set(query, refresh)
  return refresh.done
}

/**
 * A list with its newest page read again. That page is the truth down to its
 * last event; what was loaded after that event stays as it was, and so do the
 * events of a Relay that's away. The list starts again from the newest page
 * when that doesn't reach it, or brings a Relay the list was loaded without.
 */
export function withNewestActivity(
  current: ActivityPages | undefined,
  newest: ActivityPage
): ActivityPages {
  const pages = current?.pages ?? []
  const loaded = pages.flatMap((page) => page.items)
  const known = new Map(loaded.map((item) => [item.id, item]))
  // Rows that didn't change keep their identity, so they don't paint again.
  const items = newest.items.map((item) =>
    replaceEqualDeep(known.get(item.id), item)
  )
  const relays = replaceEqualDeep(pages[0]?.relays, newest.relays)
  const restarted = {
    pageParams: [null],
    pages: [{ ...newest, items, relays }],
  }

  const away = new Set(
    relays.flatMap(({ id, unavailable }) => (unavailable ? [id] : []))
  )
  const isWhole = newest.nextCursor === null
  const end = isWhole
    ? loaded.length - 1
    : loaded.findIndex(({ id }) => id === items.at(-1)?.id)
  if (
    end === -1 ||
    pages.some(
      (page) =>
        page.relays.length !== relays.length ||
        relays.some(({ id }) => !away.has(id) && isLoadedWithout(page, id))
    )
  ) {
    return restarted
  }

  const read = new Set(items.map(({ id }) => id))
  const keptItems = loaded
    .slice(0, end + 1)
    .filter(({ id, relay }) => away.has(relay.id) && !read.has(id))
  return {
    pageParams: [null],
    pages: [
      {
        items: [
          ...(keptItems.length === 0
            ? items
            : [...items, ...keptItems].sort(
                (left, right) => right.occurredAt - left.occurredAt
              )),
          ...loaded.slice(end + 1),
        ],
        kept: [...away].filter((id) =>
          pages.every((page) => !isLoadedWithout(page, id))
        ),
        nextCursor:
          isWhole && away.size === 0
            ? null
            : (pages.at(-1)?.nextCursor ?? null),
        relays,
      },
    ],
  }
}

function isLoadedWithout(page: LoadedActivityPage, relayId: string): boolean {
  const relay = page.relays.find(({ id }) => id === relayId)
  return !relay || (relay.unavailable && !page.kept?.includes(relayId))
}

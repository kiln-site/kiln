import {
  replaceEqualDeep,
  type InfiniteData,
  type Query,
  type QueryClient,
} from "@tanstack/react-query"

import { ensuringPromise, recoverPromise } from "@/effect/promise"
import { joinActivityPages, type ActivityFilters } from "@/lib/activity-query"
import { restartInfiniteList } from "@/lib/infinite-list"
import {
  activityInfiniteQueryOptions,
  queryKeys,
  readActivityPage,
} from "@/lib/query-options"
import type { ActivityPage } from "@/server/activity"

/**
 * A page as a list holds it. A list that was brought up to date is one page
 * down to where it's loaded, and has everything from before `readAt` but what
 * the Relays that were away then recorded. It has theirs from before they
 * left, at `leftAt`, unless some of it was loaded without them.
 */
type LoadedActivityPage = ActivityPage & {
  readonly leftAt?: Readonly<Record<string, number>>
}
export type ActivityPages = InfiniteData<LoadedActivityPage, string | null>

// What a list shown this long ago may be missing: a Relay records what
// browsers send it directly, such as console commands, without telling Hearth.
const activityStaleMs = 10_000

// How far a Relay's clock may be behind Hearth's.
const clockMarginMs = 60_000
// A change that finished takes the place of what its Relay recorded while it
// ran, so a refresh reads the newest rows again too, as long as they're recent.
// A list that's opened again goes further back, for changes that ran for longer.
const recent = { ms: 60 * 60_000, rows: 40 }
const recentWhenOpened = { ms: 24 * 60 * 60_000, rows: 200 }
// Once it has read more new rows than this and there are more to come, a
// list starts again from the newest.
const maximumNewRows = 200

// The first pages of lists that have to start again before anything is added
// to them, since what they have may be hidden from the viewer now.
const outdated = new WeakSet<LoadedActivityPage>()

/** Restarts one list at its first page. */
export function restartActivity(
  queryClient: QueryClient,
  filters: ActivityFilters
): Promise<void> {
  return restartInfiniteList(queryClient, activityInfiniteQueryOptions(filters))
}

/**
 * Replaces the lists that are shown once what someone may see has changed.
 * One on its first read has nothing to replace.
 */
export async function replaceShownActivity(
  queryClient: QueryClient,
  predicate: (query: Query) => boolean
): Promise<void> {
  const queries = queryClient.getQueryCache().findAll({
    predicate: (query) =>
      predicate(query) &&
      (query.state.data !== undefined || query.state.fetchStatus === "idle"),
    queryKey: ["activity", "page"],
    type: "active",
  })
  await Promise.all(
    queries.map((query) => {
      const { queryKey } = query
      const before = loadedActivity(query)?.pages[0]
      if (before) outdated.add(before)
      return ensuringPromise(
        () => restartActivity(queryClient, queryKey[2] as ActivityFilters),
        () => {
          // Left before it was replaced, it isn't shown again.
          if (
            before &&
            loadedActivity(query)?.pages[0] === before &&
            query.getObserversCount() === 0
          ) {
            queryClient.removeQueries({ exact: true, queryKey })
          }
        }
      )
    })
  )
}

/**
 * Brings every cached list up to date with something new: one that's shown or
 * being read or refreshed reads what's new, keeping what was scrolled through,
 * and the others are marked stale for when they're opened.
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
    queries.map((query) =>
      query.getObserversCount() > 0 ||
      query.state.fetchStatus === "fetching" ||
      refreshes.has(query)
        ? readNewActivity(queryClient, query)
        : queryClient.invalidateQueries({
            exact: true,
            queryKey: query.queryKey,
            refetchType: "none",
          })
    )
  )
}

/** Brings one shown list up to date, if it may have missed something. */
export async function refreshStaleActivity(
  queryClient: QueryClient,
  filters: ActivityFilters,
  { isOpening }: { readonly isOpening: boolean }
): Promise<void> {
  const { queryKey } = activityInfiniteQueryOptions(filters)
  const query = queryClient.getQueryCache().find({ exact: true, queryKey })
  if (!query?.state.data) return
  if (
    query.state.isInvalidated ||
    Date.now() - query.state.dataUpdatedAt > activityStaleMs
  ) {
    await readNewActivity(queryClient, query, isOpening)
  }
}

function loadedActivity(query: Query): ActivityPages | undefined {
  return query.state.data as ActivityPages | undefined
}

const refreshes = new WeakMap<
  Query,
  { again: boolean; done: Promise<void>; isOpening: boolean }
>()

// One refresh of a list at a time, so an older answer can't land on a newer
// one. What happens meanwhile is read once more after it, however much that is.
function readNewActivity(
  queryClient: QueryClient,
  query: Query,
  isOpening = false
): Promise<void> {
  const running = refreshes.get(query)
  if (running) {
    running.again = true
    running.isOpening ||= isOpening
    return running.done
  }
  const filters = query.queryKey[2] as ActivityFilters
  const isFetching = () => query.state.fetchStatus === "fetching"
  const fetched = () =>
    recoverPromise(
      () => query.fetch(),
      () => undefined
    )
  const refresh = { again: true, done: Promise.resolve(), isOpening }
  const finish = () => {
    if (refreshes.get(query) === refresh) refreshes.delete(query)
  }
  const read = async () => {
    while (refresh.again) {
      const again = refresh.isOpening ? recentWhenOpened : recent
      refresh.again = false
      refresh.isOpening = false
      while (isFetching()) await fetched()
      const before = loadedActivity(query)
      const newer =
        before &&
        !outdated.has(before.pages[0]!) &&
        (await readSince(filters, before, again))
      // A read under way, of the first page or the next, would write over this.
      while (isFetching()) await fetched()
      // Forgotten meanwhile, it may be another list by now.
      if (queryClient.getQueryCache().get(query.queryHash) !== query) break
      const list = loadedActivity(query)
      if (list?.pages[0] !== before?.pages[0]) {
        // It started again meanwhile, perhaps from something newer.
        refresh.again = true
        continue
      }
      const refreshed =
        list &&
        newer &&
        !outdated.has(list.pages[0]!) &&
        withNewActivity(list, newer)
      if (refreshed) {
        queryClient.setQueryData(queryKeys.activity.page(filters), refreshed)
      } else {
        await restartActivity(queryClient, filters)
      }
    }
    // Right away, so what's asked for from here on starts a refresh.
    finish()
  }
  refresh.done = ensuringPromise(read, finish)
  refreshes.set(query, refresh)
  return refresh.done
}

/** Everything a list may be missing: all there is from a time on. */
interface NewActivity {
  readonly from: number
  readonly page: ActivityPage
}

/**
 * Reads what a list may be missing, and its recent rows again, or null when
 * that's too much. A Relay that's away doesn't hold the others back to when it
 * left. Once it answers again, what it recorded since then is read too.
 */
async function readSince(
  filters: ActivityFilters,
  list: ActivityPages,
  again: typeof recent
): Promise<NewActivity | null> {
  const newest = list.pages[0]!
  const readTo = relaysReadTo(list)
  const loaded = list.pages.flatMap(({ items }) => items)
  const known = new Set(loaded.map(({ id }) => id))
  const lastAgain = loaded.at(again.rows - 1)?.occurredAt ?? 0
  let { readFrom } = newest
  while (true) {
    const expected = new Set(
      readFrom.flatMap(({ id, unavailable }) => (unavailable ? [] : [id]))
    )
    const since = Math.min(
      newest.readAt,
      ...[...expected].flatMap((id) => readTo.get(id) ?? [])
    )
    const from = Math.max(
      Math.min(
        since - clockMarginMs,
        Math.max(lastAgain, since - again.ms),
        filters.to ? Date.parse(filters.to) : Infinity
      ),
      filters.from ? Date.parse(filters.from) : 0,
      loadedTo(list)
    )
    const page = await readAllFrom(filters, from, known)
    if (!page) return null
    const isOneBack = page.readFrom.some(
      ({ id, unavailable }) =>
        !unavailable && !expected.has(id) && readTo.has(id)
    )
    if (!isOneBack) return { from, page }
    readFrom = page.readFrom
  }
}

async function readAllFrom(
  filters: ActivityFilters,
  from: number,
  known: ReadonlySet<string>
): Promise<ActivityPage | null> {
  const range = { ...filters, from: new Date(from).toISOString() }
  let read = await readActivityPage(range, null)
  while (read.nextCursor !== null) {
    const newRows = read.items.filter(({ id }) => !known.has(id)).length
    if (newRows > maximumNewRows) return null
    read = joinActivityPages(
      read,
      await readActivityPage(range, read.nextCursor)
    )
  }
  return read
}

// When the last event a list is loaded to happened. What's older comes with
// its next page.
function loadedTo({ pages }: ActivityPages): number {
  const last = pages.at(-1)
  if (!last || last.nextCursor === null) return 0
  return pages.flatMap(({ items }) => items).at(-1)?.occurredAt ?? 0
}

// Up to when a list has everything each Relay recorded, as far back as it's
// loaded. One that some of it was loaded without has no such time.
function relaysReadTo(list: ActivityPages): ReadonlyMap<string, number> {
  const [newest, ...older] = list.pages
  return new Map(
    newest!.readFrom.flatMap(({ id, unavailable }) => {
      const readTo = unavailable ? newest!.leftAt?.[id] : newest!.readAt
      return readTo !== undefined &&
        older.every(({ readFrom }) =>
          readFrom.some((relay) => relay.id === id && !relay.unavailable)
        )
        ? [[id, readTo] as const]
        : []
    })
  )
}

// A list with what's new in it. That's the truth from its start on, but for
// the Relays that are away: theirs stays as it was, like everything older.
// Null when it can't go on from what was loaded: some of that is without a
// Relay that's back, something else from before may show in it now, there are
// other Relays, or nothing is left of it.
function withNewActivity(
  list: ActivityPages,
  { from, page }: NewActivity
): ActivityPages | null {
  const readTo = relaysReadTo(list)
  const { readFrom, relays } = list.pages[0]!
  if (
    list.pages.some(({ version }) => version !== page.version) ||
    page.readFrom.length !== readFrom.length ||
    page.readFrom.some(({ id, unavailable }) =>
      unavailable ? readFrom.every((relay) => relay.id !== id) : !readTo.has(id)
    )
  ) {
    return null
  }

  const loaded = list.pages.flatMap(({ items }) => items)
  const nextCursor = list.pages.at(-1)?.nextCursor ?? null
  const known = new Map(loaded.map((item) => [item.id, item]))
  const end = loadedTo(list)
  const current = page.items.flatMap((item) => {
    const before = known.get(item.id)
    // Past where the list is loaded, it comes with the next page.
    if (!before && item.occurredAt <= end) return []
    // Rows that didn't change keep their identity, so they don't paint again.
    return [replaceEqualDeep(before, item)]
  })
  const read = new Set(current.map(({ id }) => id))
  const away = new Set(
    page.readFrom.flatMap(({ id, unavailable }) => (unavailable ? [id] : []))
  )
  const items = [
    ...current,
    ...loaded.filter(
      ({ id, occurredAt, recordedBy }) =>
        !read.has(id) && (occurredAt < from || away.has(recordedBy))
    ),
  ].sort((left, right) => right.occurredAt - left.occurredAt)
  if (items.length === 0 && nextCursor !== null) return null
  return {
    pageParams: [null],
    pages: [
      {
        items,
        leftAt: Object.fromEntries([...readTo].filter(([id]) => away.has(id))),
        nextCursor,
        readAt: page.readAt,
        readFrom: page.readFrom,
        relays: replaceEqualDeep(relays, page.relays),
        version: page.version,
      },
    ],
  }
}

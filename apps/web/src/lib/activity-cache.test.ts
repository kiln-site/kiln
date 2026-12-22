import {
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query"
import { beforeEach, expect, test, vi } from "vite-plus/test"

import {
  refreshActivity,
  refreshActivityWithout,
  withNewestActivity,
  type ActivityPages,
} from "@/lib/activity-cache"
import { activityInfiniteQueryOptions, queryKeys } from "@/lib/query-options"
import type { ActivityPage } from "@/server/activity"

const hearth = vi.hoisted(() => ({
  newest: null as unknown,
  read: [] as Array<string | null>,
  // Holds back an answer after it was read, like a slow response.
  sending: Promise.resolve(),
}))
vi.mock("@/server/activity", () => ({
  getActivityPage: async ({ data }: { data: { cursor: string | null } }) => {
    hearth.read.push(data.cursor)
    const { newest, sending } = hearth
    await sending
    return newest
  },
}))

// Each event as its Relay's letter and when it happened, as in "a90".
const page = (
  ids: ReadonlyArray<string>,
  nextCursor: string | null,
  away: ReadonlyArray<string> = []
) =>
  ({
    items: ids.map((id) => ({
      id,
      occurredAt: Number(id.slice(1)),
      relay: { id: id[0] },
    })),
    nextCursor,
    relays: ["a", "b"].map((id) => ({
      id,
      name: id,
      unavailable: away.includes(id),
    })),
  }) as unknown as ActivityPage

const loaded = (away: ReadonlyArray<string> = []): ActivityPages => ({
  pageParams: [null, "after-70"],
  pages: [
    page(["a90", "b80", "a70"], "after-70"),
    page(["b60", "a50"], "after-50", away),
  ],
})
const ids = (list: ActivityPages | undefined) =>
  list?.pages.flatMap(({ items }) => items.map(({ id }) => id))
const nextCursor = (list: ActivityPages) => list.pages.at(-1)?.nextCursor

beforeEach(() => {
  hearth.newest = page(["b95", "a90", "b80"], "after-80")
  hearth.read = []
  hearth.sending = Promise.resolve()
})

test("something new joins the list, keeping what was scrolled through", () => {
  const before = loaded()
  const after = withNewestActivity(
    before,
    page(["b95", "a90", "b80"], "after-80")
  )

  expect(ids(after)).toEqual(["b95", "a90", "b80", "a70", "b60", "a50"])
  expect(nextCursor(after)).toBe("after-50")
  // The rows it already had stay the same rows, so they don't paint again.
  expect(after.pages[0]!.items[1]).toBe(before.pages[0]!.items[0])
})

test("a list too far behind the newest page starts again from it", () => {
  const after = withNewestActivity(loaded(), page(["a99", "b98"], "after-98"))

  // Kept, what it had would hide the events between.
  expect(ids(after)).toEqual(["a99", "b98"])
  expect(nextCursor(after)).toBe("after-98")
})

test("a Relay that goes away and comes back leaves its events where they were", () => {
  const without = withNewestActivity(
    loaded(),
    page(["b95", "b80", "b60"], "after-60", ["a"])
  )
  expect(ids(without)).toEqual(["b95", "a90", "b80", "a70", "b60", "a50"])

  // Even when nothing else is left to show.
  const alone = withNewestActivity(without, page([], null, ["a", "b"]))
  expect(ids(alone)).toEqual(["b95", "a90", "b80", "a70", "b60", "a50"])
  expect(nextCursor(alone)).toBe("after-50")

  const back = withNewestActivity(
    alone,
    page(["a97", "b95", "a90"], "after-90")
  )
  expect(ids(back)).toEqual(["a97", "b95", "a90", "b80", "a70", "b60", "a50"])
})

test("a list loaded without a Relay starts again once it's back", () => {
  const after = withNewestActivity(
    loaded(["a"]),
    page(["b95", "a90", "b80"], "after-80")
  )

  // Its older events are missing from what was loaded.
  expect(ids(after)).toEqual(["b95", "a90", "b80"])
  expect(nextCursor(after)).toBe("after-80")
})

test("only a list that's shown is read again when something happens", async () => {
  const client = new QueryClient()
  const shown = queryKeys.activity.page({})
  const other = queryKeys.activity.page({ type: "power" })
  client.setQueryData(shown, loaded())
  client.setQueryData(other, loaded())
  const stop = new QueryObserver(client, {
    queryKey: shown,
    staleTime: Infinity,
  }).subscribe(() => undefined)

  await refreshActivity(client)
  stop()

  expect(ids(client.getQueryData(shown))?.[0]).toBe("b95")
  expect(ids(client.getQueryData(other))?.[0]).toBe("a90")
  expect(client.getQueryState(other)?.isInvalidated).toBe(true)
})

test("clearing a search shows the list as it was scrolled, without reading it all again", async () => {
  const client = new QueryClient()
  client.setQueryData(queryKeys.activity.page({}), loaded(), { updatedAt: 1 })
  client.setQueryData(queryKeys.activity.page({ q: "stop" }), loaded())
  await client.invalidateQueries({
    queryKey: queryKeys.activity.page({}),
    refetchType: "none",
  })
  const list = new InfiniteQueryObserver(
    client,
    activityInfiniteQueryOptions({ q: "stop" })
  )
  const stop = list.subscribe(() => undefined)

  list.setOptions(activityInfiniteQueryOptions({}))
  const { fetchStatus } = list.getCurrentResult()
  stop()

  expect(ids(list.getCurrentResult().data)).toEqual([
    "a90",
    "b80",
    "a70",
    "b60",
    "a50",
  ])
  expect(fetchStatus).toBe("idle")
  expect(hearth.read).toEqual([])
})

const show = (list: ActivityPages) => {
  const client = new QueryClient()
  const queryKey = queryKeys.activity.page({})
  client.setQueryData(queryKey, list)
  new QueryObserver(client, { queryKey, staleTime: Infinity }).subscribe(
    () => undefined
  )
  return { client, shown: () => ids(client.getQueryData(queryKey)) }
}

test("what happens during a refresh is read after it, never lost to it", async () => {
  const { client, shown } = show(loaded())
  let answer = () => undefined as void
  hearth.sending = new Promise((resolve) => {
    answer = resolve
  })
  const first = refreshActivity(client)
  await vi.waitFor(() => expect(hearth.read).toHaveLength(1))

  hearth.newest = page(["a99", "b95", "a90"], "after-90")
  hearth.sending = Promise.resolve()
  const more = [refreshActivity(client), refreshActivity(client)]
  answer()
  await Promise.all([first, ...more])

  expect(shown()?.slice(0, 3)).toEqual(["a99", "b95", "a90"])
  expect(hearth.read).toHaveLength(2)
})

test("only a list loaded without a Relay is read again when it's back", async () => {
  const complete = show(loaded())
  const without = show(loaded(["a"]))

  await refreshActivityWithout(complete.client, "a")
  expect(hearth.read).toEqual([])
  await refreshActivityWithout(without.client, "a")

  expect(without.shown()).toEqual(["b95", "a90", "b80"])
})

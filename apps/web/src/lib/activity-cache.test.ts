import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query"
import { beforeEach, expect, test, vi } from "vite-plus/test"

import {
  refreshActivity,
  refreshStaleActivity,
  replaceShownActivity,
} from "@/lib/activity-cache"
import {
  activityRelays,
  type ActivityFilters,
  type ActivityPageQuery,
} from "@/lib/activity-query"
import { activityInfiniteQueryOptions, queryKeys } from "@/lib/query-options"

interface Event {
  readonly id: string
  readonly at: number
  readonly relay: string
}

// Hearth as a browser sees it: what its Relays recorded, read three to a page,
// and which of them don't answer.
const hearth = vi.hoisted(() => ({
  away: new Set<string>(),
  // When a server on Relay s, which the person can't see, was copied to
  // Relay a with its history.
  copiedAt: null as number | null,
  events: [] as Array<Event>,
  // What each Relay is called now, when that's not its letter.
  names: {} as Record<string, string>,
  now: 0,
  reads: [] as Array<{ cursor: string | null; from?: string }>,
  relays: ["a", "b", "c"],
  // Holds back an answer after it was read, like a slow response.
  sending: (): Promise<unknown> => Promise.resolve(),
}))
vi.mock("@/server/activity", () => ({
  getActivityPage: async ({
    data: { cursor, from, q = "", to },
  }: {
    data: ActivityPageQuery
  }) => {
    const { away, copiedAt, events, names, now, reads, relays, sending } =
      hearth
    const readFrom = copiedAt === null ? relays : [...relays, "s"]
    reads.push({ cursor, ...(from ? { from } : {}) })
    const found = events
      .filter(
        ({ at, relay }) =>
          !away.has(relay) &&
          (relay !== "s" || (copiedAt !== null && at <= copiedAt)) &&
          (cursor === null || at < Number(cursor)) &&
          (from === undefined || at >= Date.parse(from)) &&
          (to === undefined || at <= Date.parse(to))
      )
      .sort((left, right) => right.at - left.at)
    // A page can find nothing in what it reads, and still have a next one.
    const read = found.slice(0, 3)
    const items = read
      .filter(({ id, relay }) => `${names[relay] ?? ""} ${id}`.includes(q))
      .map(({ at, id, relay }) => ({
        id,
        occurredAt: at,
        recordedBy: relay,
        relay: { id: relay === "s" ? "a" : relay },
      }))
    const page = {
      items,
      nextCursor: found.length > read.length ? String(read.at(-1)!.at) : null,
      readAt: now,
      readFrom: readFrom.map((id) => ({ id, unavailable: away.has(id) })),
      relays: relays.map((id) => ({
        id,
        name: id,
        unavailable:
          away.has(id) || (id === "a" && copiedAt !== null && away.has("s")),
      })),
      version: JSON.stringify([copiedAt, q && names]),
    }
    await sending()
    return page
  },
}))

const minute = 60_000

// An event as its Relay's letter and the minute it happened, as in "a90".
const event = (id: string): Event => ({
  at: Number(id.slice(1)) * minute,
  id,
  relay: id[0]!,
})
const happened = (minutes: number, ...ids: ReadonlyArray<string>) => {
  hearth.now = minutes * minute
  hearth.events.push(...ids.map(event))
}

const open = async (
  filters: ActivityFilters = {},
  client = new QueryClient()
) => {
  const list = new InfiniteQueryObserver(
    client,
    activityInfiniteQueryOptions(filters)
  )
  const close = list.subscribe(() => undefined)
  await vi.waitFor(
    () => expect(list.getCurrentResult().isPending).toBe(false),
    { interval: 1 }
  )
  const rows = () =>
    list.getCurrentResult().data?.pages.flatMap(({ items }) => items) ?? []
  return {
    client,
    close,
    list,
    // As the table does, never over a read that replaces the list.
    loadMore: async () => {
      const { hasNextPage, isFetching } = list.getCurrentResult()
      if (hasNextPage && !isFetching) await list.fetchNextPage()
    },
    rows,
    shown: () =>
      rows()
        .map(({ id }) => id)
        .join(" "),
  }
}

beforeEach(() => {
  hearth.away = new Set()
  hearth.copiedAt = null
  hearth.events = []
  hearth.names = {}
  hearth.reads = []
  hearth.sending = () => Promise.resolve()
  happened(1000, "a990", "b980", "c970", "a500", "b400", "c300", "a200")
})

test("something new joins the list, keeping what was scrolled through", async () => {
  const { client, shown, list, loadMore, rows } = await open()
  await loadMore()
  const [newest] = rows()

  happened(1010, "b1005")
  await refreshActivity(client)

  expect(shown()).toBe("b1005 a990 b980 c970 a500 b400 c300")
  // The rows it already had stay the same rows, so they don't paint again.
  expect(rows()[1]).toBe(newest)
  // It goes on from where it was loaded to.
  await loadMore()
  expect(shown()).toMatch(/ a200$/u)
  expect(list.getCurrentResult().hasNextPage).toBe(false)
})

test("a list shows what a change that finished replaced only until then", async () => {
  const { client, shown } = await open()

  hearth.events = hearth.events.filter(({ id }) => id !== "b980")
  happened(1010, "b1005")
  await refreshActivity(client)

  expect(shown()).toBe("b1005 a990 c970")
})

test("a list that's opened again leaves out what a long change replaced", async () => {
  const client = new QueryClient()
  const { close, loadMore } = await open({}, client)
  await loadMore()

  // Longer ago than a refresh looks back over.
  hearth.events = hearth.events.filter(({ id }) => id !== "b400")
  happened(1010, "b1005")
  await refreshActivity(client)
  close()
  await refreshActivity(client)
  const { shown } = await open({}, client)
  await refreshStaleActivity(client, {}, { isOpening: true })

  // As far as it was scrolled, all the same.
  expect(shown()).toBe("b1005 a990 b980 c970 a500 c300")
})

test("a list too far behind starts again from the newest page", async () => {
  const { client, shown, loadMore } = await open()
  await loadMore()

  happened(
    2000,
    ...Array.from({ length: 220 }, (_, index) => `a${1700 + index}`)
  )
  await refreshActivity(client)

  // Kept, what it had would hide the events between.
  expect(shown()).toBe("a1919 a1918 a1917")
})

test("a list stays as it was scrolled, however much just happened", async () => {
  hearth.events.push(
    ...Array.from({ length: 260 }, (_, index) => ({
      at: 1000 * minute - index,
      id: `${index % 2 ? "a" : "b"}-${index}`,
      relay: index % 2 ? "a" : "b",
    }))
  )
  const { client, loadMore, rows } = await open()
  while (rows().length < 240) await loadMore()
  const scrolled = rows()

  await refreshActivity(client)
  expect(rows()).toEqual(scrolled)
  hearth.away.add("a")
  await refreshActivity(client)
  expect(rows()).toEqual(scrolled)
})

test("a search follows what's renamed", async () => {
  const { client, loadMore, shown } = await open({ q: "orchid" })
  expect(shown()).toBe("")

  hearth.names = { a: "orchid" }
  happened(1010, "a1005")
  await refreshActivity(client)
  await loadMore()
  // What happened long before is found by its name now too.
  expect(shown()).toBe("a1005 a990 a500")

  hearth.names = { a: "lily" }
  await refreshActivity(client)
  expect(shown()).toBe("")
})

test("a Relay that goes away keeps its events, and brings those it missed", async () => {
  const { client, shown, loadMore } = await open()
  await loadMore()

  hearth.away.add("a")
  happened(1100, "a1050", "b1090")
  await refreshActivity(client)
  expect(shown()).toBe("b1090 a990 b980 c970 a500 b400 c300")

  // The others go on without waiting for it, long past what a refresh
  // usually looks back over.
  happened(2000, "b1990")
  await refreshActivity(client)
  hearth.away.delete("a")
  happened(2001)
  await refreshActivity(client)
  expect(shown()).toBe("b1990 b1090 a1050 a990 b980 c970 a500 b400 c300")
})

test("a list loaded without a Relay starts again once it's back", async () => {
  const { client, shown, loadMore } = await open()
  hearth.away.add("a")
  await loadMore()
  expect(shown()).toBe("a990 b980 c970 b400 c300")

  hearth.away.delete("a")
  await refreshActivity(client)

  // Its older events are missing from what was loaded.
  expect(shown()).toBe("a990 b980 c970")
})

test("a Relay that comes back while a list opens isn't left out of it", async () => {
  hearth.away.add("a")
  let answer = () => undefined as void
  hearth.sending = () =>
    new Promise<void>((resolve) => {
      answer = resolve
    })
  const client = new QueryClient()
  const opening = open({}, client)
  await vi.waitFor(() => expect(hearth.reads).toHaveLength(1))

  hearth.away.delete("a")
  hearth.sending = () => Promise.resolve()
  const refresh = refreshActivity(client)
  answer()
  const { shown } = await opening
  await refresh

  expect(shown()).toBe("a990 b980 c970")
})

test("a copy that finishes brings its history into a list that was read before", async () => {
  hearth.events.push(event("s950"), event("s100"))
  const { client, loadMore, shown } = await open()
  while (shown().split(" ").length < 7) await loadMore()

  hearth.copiedAt = 1005 * minute
  happened(1010, "a1006")
  await refreshActivity(client)
  while (shown().split(" ").length < 10) await loadMore()

  expect(shown()).toBe("a1006 a990 b980 c970 s950 a500 b400 c300 a200 s100")
})

test("a list goes on without a copy's history while that can't be read", async () => {
  hearth.events.push(event("s950"))
  hearth.copiedAt = 960 * minute
  hearth.away.add("s")
  const { client, loadMore, shown } = await open()
  await loadMore()

  happened(1010, "a1005")
  await refreshActivity(client)
  // A change that finished, in place of what the copy's Relay recorded.
  hearth.events = hearth.events.filter(({ id }) => id !== "a1005")
  happened(1020, "a1015")
  await refreshActivity(client)
  expect(shown()).toBe("a1015 a990 b980 c970 a500 b400 c300")

  hearth.away.delete("s")
  await refreshActivity(client)
  await loadMore()
  expect(shown()).toBe("a1015 a990 b980 c970 s950 a500")
})

test("a list keeps a copy's history once that can't be read anymore", async () => {
  hearth.events.push(event("s985"))
  hearth.copiedAt = 986 * minute
  const { client, shown } = await open()
  expect(shown()).toBe("a990 s985 b980")

  hearth.away.add("s")
  await refreshActivity(client)

  expect(shown()).toBe("a990 s985 b980")
})

test("a Relay that part of a search went without is named as missing", async () => {
  hearth.away.add("a")
  hearth.sending = async () => {
    hearth.away.delete("a")
  }

  // On the second page: the first found nothing.
  const { shown, list } = await open({ q: "c3" })

  expect(shown()).toBe("c300")
  expect(
    activityRelays(list.getCurrentResult().data?.pages ?? []).flatMap(
      ({ id, unavailable }) => (unavailable ? [id] : [])
    )
  ).toEqual(["a"])
})

test("a refresh looks only as far back as there may be something new", async () => {
  const { client } = await open({ q: "b" })
  hearth.reads = []

  happened(1010, "b1005")
  await refreshActivity(client)

  // Not through everything a search leaves out.
  expect(
    hearth.reads.every(
      ({ from }) => from && Date.parse(from) >= (1000 - 60) * minute
    )
  ).toBe(true)
})

test("only a list that's shown is read again when something happens", async () => {
  const client = new QueryClient()
  const other = await open({ type: "power" }, client)
  other.close()
  const list = await open({}, client)

  happened(1010, "b1005")
  await refreshActivity(client)

  expect(list.shown()).toMatch(/^b1005 /u)
  const state = client.getQueryState(queryKeys.activity.page({ type: "power" }))
  expect(state?.isInvalidated).toBe(true)
})

test("a list left while it's refreshed isn't missing what happened meanwhile", async () => {
  const client = new QueryClient()
  const { close } = await open({}, client)
  let answer = () => undefined as void
  hearth.sending = () =>
    new Promise<void>((resolve) => {
      answer = resolve
    })
  hearth.reads = []
  const refresh = refreshActivity(client)
  await vi.waitFor(() => expect(hearth.reads).toHaveLength(1))

  close()
  happened(1010, "b1005")
  hearth.sending = () => Promise.resolve()
  const later = refreshActivity(client)
  answer()
  await Promise.all([refresh, later])

  // Opened again right away, before it counts as stale.
  const { shown } = await open({}, client)
  await refreshStaleActivity(client, {}, { isOpening: true })
  expect(shown()).toMatch(/^b1005 /u)
})

test("clearing a search shows the list as it was scrolled, without reading it all again", async () => {
  const client = new QueryClient()
  const { shown, list, loadMore } = await open({}, client)
  await loadMore()
  const scrolled = shown()
  list.setOptions(activityInfiniteQueryOptions({ q: "b" }))
  await vi.waitFor(() =>
    expect(list.getCurrentResult().isPlaceholderData).toBe(false)
  )
  await client.invalidateQueries({
    queryKey: queryKeys.activity.page({}),
    refetchType: "none",
  })
  hearth.reads = []

  list.setOptions(activityInfiniteQueryOptions({}))

  expect(shown()).toBe(scrolled)
  expect(list.getCurrentResult().fetchStatus).toBe("idle")
  expect(hearth.reads).toEqual([])
})

// Whatever order things happen in, however reads overlap, a list ends up with
// what a new one scrolled as far would have.
test("a list is never missing an event, or shows one twice, however it got there", async () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    let state = seed * 7_919
    const random = (below: number) => {
      state = (state * 48_271) % 2_147_483_647
      return state % below
    }
    hearth.away = new Set()
    hearth.copiedAt = null
    hearth.events = []
    hearth.now = 100_000 * minute
    const pause = async () => {
      for (let turns = random(12); turns > 0; turns -= 1)
        await Promise.resolve()
    }
    hearth.sending = pause
    const record = () => {
      hearth.now += 1 + random(random(4) === 0 ? 300 * minute : 2 * minute)
      const relay = [...hearth.relays, "s"][random(4)]!
      hearth.events.push({
        at: hearth.now,
        id: `${relay}${hearth.now}`,
        relay,
      })
      return relay
    }
    for (let count = random(30); count > 0; count -= 1) record()
    const opened = await open()
    const { client, close, loadMore, rows } = opened
    const ids = () => rows().map(({ id }) => id)
    const expectWhole = ({ list, rows } = opened) => {
      const shown = rows().map(({ id }) => id)
      const { copiedAt } = hearth
      const all = hearth.events
        .filter(
          ({ at, relay }) =>
            relay !== "s" || (copiedAt !== null && at <= copiedAt)
        )
        .sort((left, right) => right.at - left.at)
        .map(({ id }) => id)
      const { hasNextPage } = list.getCurrentResult()
      expect(shown, `seed ${seed}`).toEqual(
        hasNextPage ? all.slice(0, shown.length || 1) : all
      )
    }

    const running: Array<Promise<unknown>> = []
    for (let step = 0; step < 40; step += 1) {
      const relay = [...hearth.relays, "s"][random(4)]!
      switch (random(8)) {
        case 0:
          hearth.away.add(relay)
          break
        case 1:
          // Hearth says when one is back.
          if (hearth.away.delete(relay)) running.push(refreshActivity(client))
          break
        case 2:
          running.push(loadMore())
          break
        case 3:
          // Hearth says what someone may see changed.
          running.push(replaceShownActivity(client, () => true))
          break
        case 4: {
          // A change that finished, in place of what its Relay recorded.
          const last = hearth.events.at(-1)
          if (!last || hearth.now - last.at > 50 * minute) break
          hearth.events.pop()
          running.push(refreshActivity(client))
          break
        }
        case 5:
          if (hearth.copiedAt !== null) break
          hearth.copiedAt = hearth.now
          running.push(refreshActivity(client))
          break
        default:
          // Hearth hears of what happens on a Relay it can reach.
          if (!hearth.away.has(record())) running.push(refreshActivity(client))
      }
      await pause()
      if (random(3) === 0) await Promise.all(running.splice(0))
      const shown = ids()
      expect(new Set(shown).size, `seed ${seed}`).toBe(shown.length)
      if (running.length === 0 && hearth.away.size === 0) expectWhole()
    }
    for (const relay of hearth.away) {
      hearth.away.delete(relay)
      running.push(refreshActivity(client))
    }
    await Promise.all(running)
    expectWhole()

    // A change that ran for hours replaces what's long past a refresh, and a
    // list that's opened again catches up with it.
    const old = hearth.events.filter(
      ({ at }) => at > hearth.now - 1400 * minute
    )
    const replaced = old[random(old.length || 1)]
    hearth.events = hearth.events.filter((one) => one !== replaced)
    close()
    await refreshActivity(client)
    const reopened = await open({}, client)
    await refreshStaleActivity(client, {}, { isOpening: true })
    expectWhole(reopened)
    reopened.close()
  }
})

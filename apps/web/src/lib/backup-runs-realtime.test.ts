import { InfiniteQueryObserver } from "@tanstack/react-query"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, expect, test, vi } from "vite-plus/test"

import type { BackupRun, BackupRunsQuery } from "@/lib/backup-runs"
import { rereadBackupRuns } from "@/lib/backup-runs-cache"
import {
  useCursorDataTableSource,
  type DataTableSource,
} from "@/lib/data-table-source"
import { refreshChangedBackupRuns } from "@/lib/hearth-realtime"
import { createAppQueryClient } from "@/lib/query-client"
import { backupRunsInfiniteQueryOptions } from "@/lib/query-options"
import { startRealtimeSync } from "@/lib/realtime-sync"

const relayId = "a".repeat(12)
const ids = Array.from({ length: 4 }, () => crypto.randomUUID())
const [first, second, ...others] = ids

// Hearth's own records, read as its server functions would. `reading` holds
// back a list page after it was read, like a slow response.
const hearth = vi.hoisted(() => ({
  statuses: new Map<string, string>(),
  // Every one there ever was, oldest first.
  created: new Array<string>(),
  // How big each one is, once it's known.
  sizes: new Map<string, number>(),
  pageSize: 100,
  reading: Promise.resolve(),
  // Holds back one backup after it was read.
  answering: Promise.resolve(),
}))
type Filter = {
  data: Pick<BackupRunsQuery, "cursor" | "direction" | "sort" | "status">
}
// The run as a list with this filter shows it, or null if it leaves it out.
// Those recorded later are newer.
const run = (id: string, { data }: Filter) => {
  const status = hearth.statuses.get(id)
  if (!status || (data.status === "active" && status !== "running")) return null
  if (!hearth.created.includes(id)) hearth.created.push(id)
  const value =
    data.sort === "size"
      ? (hearth.sizes.get(id) ?? null)
      : hearth.created.indexOf(id)
  const bytes = hearth.sizes.get(id) ?? null
  return { artifacts: [], bytes, id, orderKey: { id, value }, status }
}
// Hearth's order: by value, those without one last, then by ID.
const inOrder =
  (direction: string) =>
  (left: { id: string; value: number | null }, right: typeof left) => {
    if (left.value !== right.value) {
      if (left.value === null) return 1
      if (right.value === null) return -1
    }
    const ascending =
      (left.value ?? 0) - (right.value ?? 0) ||
      Number(left.id > right.id) - Number(left.id < right.id)
    return direction === "asc" ? ascending : -ascending
  }
vi.mock("@/server/backups", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getBackupRunForQuery: async (
    query: Filter & { data: { backupId: string } }
  ) => {
    const found = run(query.data.backupId, query)
    await hearth.answering
    return found
  },
  getBackupRunsPage: async (query: Filter) => {
    const { cursor, direction } = query.data
    const compare = inOrder(direction)
    const after = cursor ? JSON.parse(cursor) : null
    const rest = [...hearth.statuses.keys()]
      .flatMap((id) => run(id, query) ?? [])
      .sort((left, right) => compare(left.orderKey, right.orderKey))
      .filter(({ orderKey }) => !after || compare(orderKey, after) > 0)
    const items = rest.slice(0, hearth.pageSize)
    const page = {
      items,
      // Where its last row was when it was read, as Hearth's cursor is.
      nextCursor:
        rest.length > hearth.pageSize
          ? JSON.stringify(items.at(-1)!.orderKey)
          : null,
    }
    await hearth.reading
    return page
  },
}))

beforeEach(() => {
  hearth.reading = Promise.resolve()
  hearth.answering = Promise.resolve()
  hearth.pageSize = 100
  hearth.sizes = new Map()
  hearth.created = []
  // The first of them is the newest.
  hearth.statuses = new Map([...ids].reverse().map((id) => [id, "running"]))
})

/** A page's list, and the stream that tells it a backup finished. */
function openList(
  filter: Partial<Pick<BackupRunsQuery, "direction" | "sort" | "status">> = {}
) {
  const stream = new EventTarget()
  class Source {
    addEventListener = stream.addEventListener.bind(stream)
    removeEventListener = stream.removeEventListener.bind(stream)
    close() {}
  }
  vi.stubGlobal("EventSource", Source)
  const queryClient = createAppQueryClient()
  const input: BackupRunsQuery = {
    direction: "desc",
    search: "",
    sort: "createdAt",
    ...filter,
  }
  const options = backupRunsInfiniteQueryOptions(input)
  const list = new InfiniteQueryObserver(queryClient, options)
  const epoch = crypto.randomUUID()
  const stopSync = startRealtimeSync(queryClient, {
    renderCursor: { epoch, sequence: 0 },
  })
  let sequence = 0
  const send = (event: object) =>
    stream.dispatchEvent(
      new MessageEvent("kiln", {
        data: JSON.stringify({ epoch, sequence: ++sequence, ...event }),
      })
    )
  const changed = (backupId: string) =>
    send({
      type: "collections.invalidate",
      scope: { backupId, relayId },
      topics: ["backups"],
    })
  send({ type: "reset", clear: false, hearth: true })
  let stopList = () => {}
  return {
    close() {
      stopList()
      stopSync()
      vi.unstubAllGlobals()
      queryClient.clear()
    },
    /** One that's new, unless it's there already. */
    record(id: string, status = "running") {
      hearth.statuses.set(id, status)
      changed(id)
    },
    finish(id: string) {
      this.record(id, "available")
    },
    remove(id: string) {
      hearth.statuses.delete(id)
      changed(id)
    },
    bytes: (id: string) =>
      list
        .getCurrentResult()
        .data?.pages.flatMap((page) => page.items)
        .find((item) => item.id === id)?.bytes,
    /** What an action on this page does once Hearth has made its change. */
    changedHere: (...backupIds: Array<string>) =>
      refreshChangedBackupRuns(queryClient, backupIds),
    hide: () => stopList(),
    /** Every list is read again, since a search can match a tag. */
    retag: () =>
      send({ type: "collections.invalidate", topics: ["instance-tags"] }),
    ids: () =>
      list
        .getCurrentResult()
        .data?.pages.flatMap((page) => page.items.map(({ id }) => id)),
    loadMore: () => list.fetchNextPage(),
    options,
    queryClient,
    reread: () => rereadBackupRuns(queryClient, input),
    show() {
      stopList = list.subscribe(() => {})
    },
    /** What the page's table is given to show. */
    table() {
      let source: DataTableSource<BackupRun> | undefined
      renderToStaticMarkup(
        createElement(function Table() {
          source = useCursorDataTableSource({
            getRowKey: ({ id }: BackupRun) => id,
            query: list.getCurrentResult(),
            resetKey: "",
          })
          return null
        })
      )
      return source!
    },
    statuses: () =>
      list
        .getCurrentResult()
        .data?.pages.flatMap((page) => page.items.map(({ status }) => status)),
  }
}

test("backups that finish together all show as finished", async () => {
  const page = openList()
  try {
    page.show()
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual(ids.map(() => "running"))
    )
    // Seen once the stream has settled, so the rest arrive as live changes.
    page.finish(first)
    await vi.waitFor(() => expect(page.statuses()).toContain("available"))
    for (const id of [second, ...others]) page.finish(id)
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual(ids.map(() => "available"))
    )
  } finally {
    page.close()
  }
})

test("a backup that finishes while its page loads shows as finished", async () => {
  const page = openList()
  let respond = () => {}
  hearth.reading = new Promise((resolve) => {
    respond = resolve
  })
  try {
    // As hovering or clicking the link does, before the table is there.
    const loading = page.queryClient.prefetchInfiniteQuery(page.options)
    page.finish(second)
    hearth.reading = Promise.resolve()
    // The change is handled before the first read's old answer arrives.
    await new Promise((resolve) => setTimeout(resolve))
    respond()
    await loading
    page.show()
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual([
        "running",
        "available",
        "running",
        "running",
      ])
    )
  } finally {
    page.close()
  }
})

test("a backup that finishes while the Active list loads leaves it", async () => {
  const page = openList({ status: "active" })
  let respond = () => {}
  hearth.reading = new Promise((resolve) => {
    respond = resolve
  })
  try {
    // The page has opened, and its table waits for the first rows.
    page.show()
    page.finish(second)
    await new Promise((resolve) => setTimeout(resolve))
    respond()
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual(["running", "running", "running"])
    )
  } finally {
    page.close()
  }
})

test("a backup that finishes while a reopened list catches up shows as finished", async () => {
  const page = openList()
  let respond = () => {}
  try {
    page.show()
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual(ids.map(() => "running"))
    )
    page.hide()
    page.finish(first)
    await vi.waitFor(() =>
      expect(
        page.queryClient.getQueryState(page.options.queryKey)?.isInvalidated
      ).toBe(true)
    )
    // Reopening rereads the list, and its answer is already out of date.
    hearth.reading = new Promise((resolve) => {
      respond = resolve
    })
    page.show()
    const caughtUp = page.reread()
    await new Promise((resolve) => setTimeout(resolve))
    page.finish(second)
    await new Promise((resolve) => setTimeout(resolve))
    respond()
    await caughtUp
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual([
        "available",
        "available",
        "running",
        "running",
      ])
    )
  } finally {
    page.close()
  }
})

test("scrolling a list that couldn't catch up doesn't pass old rows off as current", async () => {
  hearth.pageSize = 3
  const page = openList()
  try {
    page.show()
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual(["running", "running", "running"])
    )
    page.hide()
    page.finish(first)
    await vi.waitFor(() =>
      expect(
        page.queryClient.getQueryState(page.options.queryKey)?.isInvalidated
      ).toBe(true)
    )
    // Reopening rereads the list, and Hearth can't be reached.
    hearth.reading = Promise.reject(new Error("Offline"))
    page.show()
    await expect(page.reread()).rejects.toThrow("Offline")
    hearth.reading = Promise.resolve()

    const { loadMore } = page.table()
    if (loadMore?.hasMore) await loadMore.loadMore()

    expect(page.table().notice?.kind).toBe("stale")
    page.table().notice?.retry?.()
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual(["available", "running", "running"])
    )
    expect(page.table().loadMore?.hasMore).toBe(true)
  } finally {
    page.close()
  }
})

test("a backup that starts joins a scrolled list where it belongs", async () => {
  hearth.pageSize = 2
  const page = openList()
  try {
    page.show()
    await vi.waitFor(() => expect(page.ids()).toEqual([first, second]))
    await page.loadMore()
    expect(page.ids()).toEqual(ids)

    const started = crypto.randomUUID()
    page.record(started)

    await vi.waitFor(() => expect(page.ids()).toEqual([started, ...ids]))
  } finally {
    page.close()
  }
})

test("a backup that belongs past what's loaded comes with its page", async () => {
  hearth.pageSize = 2
  const page = openList({ direction: "asc" })
  try {
    page.show()
    const oldest = [...ids].reverse()
    await vi.waitFor(() => expect(page.ids()).toEqual(oldest.slice(0, 2)))

    const started = crypto.randomUUID()
    page.record(started)
    page.finish(oldest[0]!)
    await vi.waitFor(() => expect(page.statuses()).toContain("available"))
    expect(page.ids()).toEqual(oldest.slice(0, 2))

    await page.loadMore()
    await page.loadMore()
    expect(page.ids()).toEqual([...oldest, started])
  } finally {
    page.close()
  }
})

test("a backup sorted by size moves to its place once it finishes", async () => {
  hearth.pageSize = 2
  hearth.sizes = new Map([
    [second, 30],
    [others[0]!, 20],
    [others[1]!, 10],
  ])
  const page = openList({ sort: "size" })
  try {
    page.show()
    await vi.waitFor(() => expect(page.ids()).toHaveLength(2))
    await page.loadMore()
    // Its size isn't known yet, so it's last.
    expect(page.ids()).toEqual([second, ...others, first])

    // Seen once the stream has settled, so the rest arrive as live changes.
    page.finish(second)
    await vi.waitFor(() => expect(page.statuses()).toContain("available"))
    // It stays there while its size grows, up to what it ends with.
    hearth.sizes.set(first, 25)
    page.record(first)
    await vi.waitFor(() => expect(page.bytes(first)).toBe(25))
    expect(page.ids()).toEqual([second, ...others, first])

    page.finish(first)

    await vi.waitFor(() =>
      expect(page.ids()).toEqual([second, first, ...others])
    )
  } finally {
    page.close()
  }
})

test("the last loaded backup stays in the list when its place changes", async () => {
  hearth.pageSize = 2
  hearth.sizes = new Map([[first, 30]])
  const page = openList({ sort: "size" })
  try {
    page.show()
    await vi.waitFor(() => expect(page.ids()).toHaveLength(2))
    const [, last] = page.ids()!

    // It now belongs before where the next page starts.
    hearth.sizes.set(last!, 10)
    page.finish(last!)
    await vi.waitFor(() => expect(page.statuses()).toContain("available"))

    await page.loadMore()
    expect(page.ids()).toHaveLength(ids.length)
    expect(page.ids()?.slice(0, 2)).toEqual([first, last])
  } finally {
    page.close()
  }
})

test("a backup that belongs where the last loaded one was isn't missed", async () => {
  hearth.pageSize = 2
  hearth.sizes = new Map(ids.map((id, index) => [id, 40 - index * 10]))
  const page = openList({ sort: "size" })
  try {
    page.show()
    await vi.waitFor(() => expect(page.ids()).toEqual([first, second]))

    // Seen once the stream has settled, so the rest arrive as live changes.
    page.finish(first)
    await vi.waitFor(() => expect(page.statuses()).toContain("available"))
    page.remove(second)
    await vi.waitFor(() => expect(page.ids()).not.toContain(second))
    const added = crypto.randomUUID()
    hearth.sizes.set(added, 35)
    page.finish(added)

    await vi.waitFor(() => expect(page.ids()).toContain(added))
    await page.loadMore()
    expect(page.ids()).toEqual([first, added, ...others])
  } finally {
    page.close()
  }
})

test.each([
  ["changed again", (page: ReturnType<typeof openList>) => page.remove(second)],
  [
    "read again as tags change",
    (page: ReturnType<typeof openList>) => {
      hearth.statuses.delete(second)
      page.retag()
    },
  ],
  [
    "closed, and opened again",
    async (page: ReturnType<typeof openList>) => {
      page.hide()
      page.remove(second)
      const { queryKey } = page.options
      await vi.waitFor(() =>
        expect(page.queryClient.getQueryState(queryKey)?.isInvalidated).toBe(
          true
        )
      )
      await page.queryClient.prefetchInfiniteQuery(page.options)
      page.show()
    },
  ],
  [
    "opened with other access",
    async (page: ReturnType<typeof openList>) => {
      page.hide()
      hearth.statuses.delete(second)
      page.queryClient.removeQueries({ queryKey: page.options.queryKey })
      await page.queryClient.prefetchInfiniteQuery(page.options)
    },
  ],
])(
  "a slow answer doesn't bring back a backup that's gone from a list %s",
  async (_, leave) => {
    const page = openList()
    const shown = () =>
      page.queryClient
        .getQueryData(page.options.queryKey)
        ?.pages.flatMap(({ items }) => items.map(({ id }) => id))
    let respond = () => {}
    try {
      page.show()
      await vi.waitFor(() => expect(shown()).toEqual(ids))
      page.finish(first)
      await vi.waitFor(() => expect(page.statuses()).toContain("available"))

      hearth.answering = new Promise((resolve) => {
        respond = resolve
      })
      const deleting = page.changedHere(second, others[0]!)
      hearth.answering = Promise.resolve()
      await leave(page)
      await vi.waitFor(() => expect(shown()).toEqual([first, ...others]))

      respond()
      await deleting
      expect(shown()).toEqual([first, ...others])
    } finally {
      page.close()
    }
  }
)

test("a change made here stands when its list can't be read again", async () => {
  const page = openList()
  try {
    page.show()
    await vi.waitFor(() => expect(page.ids()).toEqual(ids))
    hearth.answering = Promise.reject(new Error("Offline"))
    hearth.reading = Promise.reject(new Error("Offline"))

    await page.changedHere(second)

    expect(page.table().notice?.kind).toBe("stale")
    expect(page.ids()).toEqual(ids)
  } finally {
    page.close()
  }
})

test("a list that's read again stays as far as it was scrolled", async () => {
  hearth.pageSize = 2
  const page = openList()
  try {
    page.show()
    await vi.waitFor(() => expect(page.ids()).toEqual([first, second]))
    await page.loadMore()

    const started = crypto.randomUUID()
    hearth.statuses.set(started, "running")
    await page.reread()

    expect(page.ids()).toEqual([started, ...ids.slice(0, 3)])
  } finally {
    page.close()
  }
})

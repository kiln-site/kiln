import { InfiniteQueryObserver } from "@tanstack/react-query"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, expect, test, vi } from "vite-plus/test"

import { getRelayInstancesCollection } from "@/lib/collections/relay-instances"
import { resetBackupRunsToFirstPage } from "@/lib/backup-runs-cache"
import { createAppClients } from "@/lib/query-client"
import type { BackupRun, BackupRunsQuery } from "@/lib/backup-runs"
import {
  useCursorDataTableSource,
  type DataTableSource,
} from "@/lib/data-table-source"
import { backupRunsInfiniteQueryOptions } from "@/lib/query-options"
import { startRealtimeSync } from "@/lib/realtime-sync"

const relayId = "a".repeat(12)
const ids = Array.from({ length: 4 }, () => crypto.randomUUID())
const [first, second, ...others] = ids

// Hearth's own records, read as its server functions would. `reading` holds
// back a list page after it was read, like a slow response.
const hearth = vi.hoisted(() => ({
  statuses: new Map<string, string>(),
  reading: Promise.resolve(),
  nextCursor: null as string | null,
}))
type Filter = { data: { cursor?: string | null; status?: "active" | null } }
// The run as a list with this filter shows it, or null if it leaves it out.
const run = (id: string, { data }: Filter) => {
  const status = hearth.statuses.get(id)
  return data.status === "active" && status !== "running"
    ? null
    : { artifacts: [], id, orderKey: { id, value: id }, status }
}
vi.mock("@/server/backups", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getBackupRunForQuery: async (
    query: Filter & { data: { backupId: string } }
  ) => run(query.data.backupId, query),
  getBackupRunsPage: async (query: Filter) => {
    const page = query.data.cursor
      ? { items: [], nextCursor: null }
      : {
          items: ids.flatMap((id) => run(id, query) ?? []),
          nextCursor: hearth.nextCursor,
        }
    await hearth.reading
    return page
  },
}))

beforeEach(() => {
  hearth.reading = Promise.resolve()
  hearth.nextCursor = null
  hearth.statuses = new Map(ids.map((id) => [id, "running"]))
})

/** A page's list, and the stream that tells it a backup finished. */
function openList(status?: "active") {
  const stream = new EventTarget()
  class Source {
    addEventListener = stream.addEventListener.bind(stream)
    removeEventListener = stream.removeEventListener.bind(stream)
    close() {}
  }
  vi.stubGlobal("EventSource", Source)
  const { dbClient, queryClient } = createAppClients()
  const input: BackupRunsQuery = {
    direction: "desc",
    search: "",
    sort: "createdAt",
    status,
  }
  const options = backupRunsInfiniteQueryOptions(input)
  const list = new InfiniteQueryObserver(queryClient, options)
  const epoch = crypto.randomUUID()
  const stopSync = startRealtimeSync(
    queryClient,
    getRelayInstancesCollection(dbClient),
    { renderCursor: { epoch, sequence: 0 } }
  )
  let sequence = 0
  const send = (event: object) =>
    stream.dispatchEvent(
      new MessageEvent("kiln", {
        data: JSON.stringify({ epoch, sequence: ++sequence, ...event }),
      })
    )
  send({ type: "reset", clear: false, hearth: true })
  let stopList = () => {}
  return {
    close() {
      stopList()
      stopSync()
      vi.unstubAllGlobals()
      queryClient.clear()
    },
    finish(id: string) {
      hearth.statuses.set(id, "available")
      send({
        type: "collections.invalidate",
        scope: { backupId: id, relayId },
        topics: ["backups"],
      })
    },
    hide: () => stopList(),
    options,
    queryClient,
    reset: () => resetBackupRunsToFirstPage(queryClient, input),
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
  const page = openList("active")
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
    const caughtUp = page.reset()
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
  hearth.nextCursor = "more"
  const page = openList()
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
    // Reopening rereads the list, and Hearth can't be reached.
    hearth.reading = Promise.reject(new Error("Offline"))
    page.show()
    await expect(page.reset()).rejects.toThrow("Offline")
    hearth.reading = Promise.resolve()

    const { loadMore } = page.table()
    if (loadMore?.hasMore) await loadMore.loadMore()

    expect(page.table().notice?.kind).toBe("stale")
    page.table().notice?.retry?.()
    await vi.waitFor(() =>
      expect(page.statuses()).toEqual([
        "available",
        "running",
        "running",
        "running",
      ])
    )
    expect(page.table().loadMore?.hasMore).toBe(true)
  } finally {
    page.close()
  }
})

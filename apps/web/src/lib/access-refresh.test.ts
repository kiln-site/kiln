import {
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query"
import { expect, test, vi } from "vite-plus/test"

import { refreshAccessQueries } from "./access-refresh"
import { refreshActivity } from "./activity-cache"
import { activityInfiniteQueryOptions, queryKeys } from "./query-options"

const hearth = vi.hoisted(() => ({
  activity: async (): Promise<ReadonlyArray<string>> => [],
}))
vi.mock("@/server/activity", () => ({
  getActivityPage: async () => ({
    items: (await hearth.activity()).map((id) => ({
      id,
      occurredAt: 1,
      relay: { id: "relay" },
    })),
    nextCursor: null,
    readAt: 1,
    relays: [{ id: "relay", name: "Relay", unavailable: false }],
  }),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

test("a grant change refreshes shown and cached reads outside the realtime topics", async () => {
  const client = new QueryClient()
  let visible = ["kept", "revoked"]
  const shown = new QueryObserver(client, {
    queryKey: ["some-page", "list"],
    queryFn: async () => visible,
    staleTime: Infinity,
  })
  const stop = shown.subscribe(() => {})
  try {
    await shown.refetch()
    await client.prefetchQuery({
      queryKey: ["another-page", "list"],
      queryFn: async () => visible,
      staleTime: Infinity,
    })
    visible = ["kept", "granted"]
    await refreshAccessQueries(client)

    expect(shown.getCurrentResult().data).toEqual(visible)
    // The cached page rereads as soon as it is shown again.
    const revisited = new QueryObserver(client, {
      queryKey: ["another-page", "list"],
      queryFn: async () => visible,
      staleTime: Infinity,
    })
    expect(revisited.getCurrentResult().data).toBeUndefined()
    const stopRevisited = revisited.subscribe(() => {})
    await vi.waitFor(() =>
      expect(revisited.getCurrentResult().data).toEqual(visible)
    )
    stopRevisited()
  } finally {
    stop()
    client.clear()
  }
})

test("a read started under the old grants cannot land over the refresh", async () => {
  const client = new QueryClient()
  const stale = deferred<Array<string>>()
  let read = () => stale.promise
  const queryKey = ["some-page", "list"]
  // A route loader waiting on a first read that began before the change.
  const loader = client.fetchQuery({ queryKey, queryFn: () => read() })
  read = async () => ["granted"]
  await refreshAccessQueries(client)
  stale.resolve(["revoked"])

  expect(await loader).toEqual(["granted"])
  expect(client.getQueryData(queryKey)).toEqual(["granted"])
  client.clear()
})

test("activity someone may no longer see leaves the list they have open", async () => {
  const client = new QueryClient()
  hearth.activity = async () => ["kept", "revoked"]
  const list = new InfiniteQueryObserver(
    client,
    activityInfiniteQueryOptions({})
  )
  const stop = list.subscribe(() => {})
  const shown = () =>
    list
      .getCurrentResult()
      .data?.pages.flatMap(({ items }) => items.map(({ id }) => id))
  await vi.waitFor(() => expect(shown()).toEqual(["kept", "revoked"]))

  // Something new was being read under the old grants.
  const stale = deferred<Array<string>>()
  hearth.activity = () => stale.promise
  const refresh = refreshActivity(client)
  hearth.activity = async () => ["kept"]
  await refreshAccessQueries(client)
  expect(shown()).toEqual(["kept"])

  stale.resolve(["new", "kept", "revoked"])
  await refresh
  expect(shown()).toEqual(["kept"])
  stop()
  client.clear()
})

test("routes revalidate on the new access before shown reads refetch", async () => {
  const client = new QueryClient()
  let canOpen = true
  const auth = new QueryObserver(client, {
    queryKey: queryKeys.auth.state,
    queryFn: async () => ({ canOpen }),
  })
  const page = new QueryObserver(client, {
    queryKey: ["lost-page"],
    queryFn: async () => {
      if (!canOpen) throw new Error("Forbidden")
      return "page"
    },
    retry: false,
  })
  const stopAuth = auth.subscribe(() => {})
  let stopPage = page.subscribe(() => {})
  try {
    await auth.refetch()
    await page.refetch()
    canOpen = false
    await refreshAccessQueries(client, {
      beforeRefetch: () => {
        // The route guard sees the new access and leaves the page.
        if (
          !client.getQueryData<{ canOpen: boolean }>(queryKeys.auth.state)
            ?.canOpen
        ) {
          stopPage()
          stopPage = () => {}
        }
      },
    })

    expect(client.getQueryState(["lost-page"])?.error).toBeNull()
  } finally {
    stopAuth()
    stopPage()
    client.clear()
  }
})

test("another page arriving under old grants cannot append revoked rows", async () => {
  const client = new QueryClient()
  const late = deferred<string[]>()
  let first = ["old"]
  const list = new InfiniteQueryObserver(client, {
    queryKey: ["directory"],
    initialPageParam: 0,
    getNextPageParam: () => 1,
    queryFn: async ({ pageParam }) => (pageParam === 0 ? first : late.promise),
  })
  const stop = list.subscribe(() => {})
  try {
    await list.refetch()
    const next = list.fetchNextPage()
    first = ["kept"]
    await refreshAccessQueries(client)
    late.resolve(["revoked"])
    await next
    expect(list.getCurrentResult().data?.pages).toEqual([["kept"]])
  } finally {
    stop()
    client.clear()
  }
})

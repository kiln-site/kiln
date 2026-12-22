import { QueryObserver } from "@tanstack/react-query"
import { expect, test, vi } from "vite-plus/test"

import { getRelayInstancesCollection } from "@/lib/collections/relay-instances"
import { instanceInventoryScope } from "@/lib/instance-inventory"
import { queryKeys } from "@/lib/query-options"
import { createAppClients } from "@/lib/query-client"
import { readRelayReachability } from "@/lib/relay-reachability"
import { refreshViewerAccess, startRealtimeSync } from "@/lib/realtime-sync"

test("a change of view and later revocations follow the replacement stream", async () => {
  const streams = new Set<Source>()
  let personal = false
  class Source extends EventTarget {
    readonly personal = personal
    constructor() {
      super()
      streams.add(this)
    }
    close() {
      streams.delete(this)
    }
  }
  vi.stubGlobal("EventSource", Source)
  const { dbClient, queryClient } = createAppClients()
  let visible = ["owned", "shared", "other"]
  const directory = new QueryObserver(queryClient, {
    queryKey: ["access-filtered-list"],
    queryFn: async () => visible,
    staleTime: Infinity,
  })
  const stop = directory.subscribe(() => {})
  const close = startRealtimeSync(
    queryClient,
    getRelayInstancesCollection(dbClient)
  )
  const epoch = crypto.randomUUID()
  const sendReset = (sequence: number, authorization: boolean) => {
    for (const stream of streams) {
      if (stream.personal !== personal) continue
      stream.dispatchEvent(
        new MessageEvent("kiln", {
          data: JSON.stringify({
            type: "reset",
            epoch,
            sequence,
            authorization,
            clear: false,
            hearth: true,
          }),
        })
      )
    }
  }
  try {
    await directory.refetch()
    personal = true
    visible = ["owned", "shared"]
    const changed = refreshViewerAccess(queryClient, { reconnectStream: true })
    sendReset(1, false)
    await changed
    expect(directory.getCurrentResult().data).toEqual(visible)

    visible = ["owned"]
    sendReset(2, true)
    await vi.waitFor(() =>
      expect(directory.getCurrentResult().data).toEqual(visible)
    )
  } finally {
    close()
    stop()
    vi.unstubAllGlobals()
    await dbClient.cleanup()
    queryClient.clear()
  }
})

test.each(["continuous", "gap", "restart"] as const)(
  "the first stream reconciles changes since server rendering (%s)",
  async (connection) => {
    const stream = new EventTarget()
    class Source {
      addEventListener = stream.addEventListener.bind(stream)
      removeEventListener = stream.removeEventListener.bind(stream)
      close() {}
    }
    vi.stubGlobal("EventSource", Source)
    const { dbClient, queryClient } = createAppClients()
    const renderCursor = { epoch: crypto.randomUUID(), sequence: 41 }
    const epoch =
      connection === "restart" ? crypto.randomUUID() : renderCursor.epoch
    const sequence = connection === "gap" ? 43 : 42
    const directory = new QueryObserver(queryClient, {
      queryKey: queryKeys.apps.directory,
      initialData: ["rendered"],
      queryFn: async () => ["refreshed"],
      staleTime: Infinity,
    })
    const inbox = new QueryObserver(queryClient, {
      queryKey: queryKeys.notifications,
      initialData: ["rendered"],
      queryFn: async () => ["new message"],
      staleTime: Infinity,
    })
    // A game server's state, read by the hydrated page while the stream
    // opens. It is current unless a change was published in between.
    let finishFirstRead = () => {}
    let state = new Promise<string>((resolve) => {
      finishFirstRead = () => resolve("starting")
    })
    const observation = new QueryObserver(queryClient, {
      queryKey: instanceInventoryScope({
        kind: "server",
        relayId: "relay",
        id: "server",
      }),
      queryFn: () => state,
      staleTime: Infinity,
    })
    // Whether each Relay is reachable, read the same way by every page.
    const reachability = new QueryObserver(queryClient, {
      queryKey: queryKeys.relay.reachability,
      queryFn: (context) =>
        readRelayReachability(context, async () => [
          {
            id: "relay",
            read: await state,
            status: "connected",
            updating: false,
          },
        ]),
      staleTime: Infinity,
    })
    const stopDirectory = directory.subscribe(() => {})
    const stopInbox = inbox.subscribe(() => {})
    const stopObservation = observation.subscribe(() => {})
    const stopReachability = reachability.subscribe(() => {})
    const close = startRealtimeSync(
      queryClient,
      getRelayInstancesCollection(dbClient),
      { renderCursor }
    )
    function send(event: object) {
      stream.dispatchEvent(
        new MessageEvent("kiln", { data: JSON.stringify({ epoch, ...event }) })
      )
    }
    try {
      state = Promise.resolve("running")
      send({ type: "reset", sequence, clear: false, hearth: true })
      // A targeted change arriving during recovery must still get through.
      send({
        type: "collections.invalidate",
        sequence: sequence + 1,
        topics: ["notifications"],
      })
      await vi.waitFor(() =>
        expect(inbox.getCurrentResult().data).toEqual(["new message"])
      )
      expect(directory.getCurrentResult().data).toEqual([
        connection === "continuous" ? "rendered" : "refreshed",
      ])
      finishFirstRead()
      await vi.waitFor(() =>
        expect(observation.getCurrentResult().data).toBe(
          connection === "continuous" ? "starting" : "running"
        )
      )
      await vi.waitFor(() =>
        expect(reachability.getCurrentResult().data).toMatchObject([
          { read: connection === "continuous" ? "starting" : "running" },
        ])
      )
      state = Promise.resolve("stopped")
      send({
        type: "reset",
        sequence: sequence + 2,
        clear: false,
        hearth: true,
      })
      await vi.waitFor(() =>
        expect(directory.getCurrentResult().data).toEqual(["refreshed"])
      )
      // Reconnecting must pick up a change missed while offline.
      await vi.waitFor(() =>
        expect(observation.getCurrentResult().data).toBe("stopped")
      )
      await vi.waitFor(() =>
        expect(reachability.getCurrentResult().data).toMatchObject([
          { read: "stopped" },
        ])
      )
    } finally {
      close()
      stopDirectory()
      stopInbox()
      stopObservation()
      stopReachability()
      vi.unstubAllGlobals()
      await dbClient.cleanup()
      queryClient.clear()
    }
  }
)

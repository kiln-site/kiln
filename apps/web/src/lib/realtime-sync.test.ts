import { QueryObserver } from "@tanstack/react-query"
import { expect, test, vi } from "vite-plus/test"

import { getRelayInstancesCollection } from "@/lib/collections/relay-instances"
import { createAppClients } from "@/lib/query-client"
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

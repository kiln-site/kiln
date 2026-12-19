import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { expect, test } from "vite-plus/test"

import { refreshHearthRealtimeTopics } from "./hearth-realtime"
import { queryKeys, serverDirectoryQueryOptions } from "./query-options"

test.each([undefined, { relayId: "relay-a" }])(
  "open lists stop showing revoked resources after an access change (%o)",
  async (scope) => {
    const client = new QueryClient()
    let visible = ["kept", "revoked"]
    const lists = [
      queryKeys.appDeployments.all({}),
      queryKeys.sharedValues,
      queryKeys.tunnels,
      serverDirectoryQueryOptions(["a".repeat(12)]).queryKey,
    ].map(
      (queryKey) =>
        new QueryObserver(client, {
          queryKey,
          queryFn: async () => visible,
          staleTime: Infinity,
        })
    )
    const unsubscribe = lists.map((list) => list.subscribe(() => {}))
    try {
      for (const list of lists)
        expect((await list.refetch()).data).toEqual(visible)
      visible = ["kept"]
      await refreshHearthRealtimeTopics(client, ["access"], scope)
      for (const list of lists)
        expect(list.getCurrentResult().data).toEqual(visible)
    } finally {
      for (const stop of unsubscribe) stop()
      client.clear()
    }
  }
)

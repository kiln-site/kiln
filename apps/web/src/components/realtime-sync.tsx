import * as React from "react"
import { useDbClient } from "@tanstack/react-db"
import { useQueryClient } from "@tanstack/react-query"
import { useLoaderData, useRouter } from "@tanstack/react-router"

import { getRelayInstancesCollection } from "@/lib/collections/relay-instances"
import { startRealtimeSync } from "@/lib/realtime-sync"

export const RealtimeSync = React.memo(function RealtimeSync() {
  const router = useRouter()
  const cursor = useLoaderData({ from: "/_app" })
  // Only the initial render can bridge the gap to the first stream.
  // Client-side loader invalidations must not reconnect that stream.
  const [renderCursor] = React.useState(cursor)
  const dbClient = useDbClient()
  const queryClient = useQueryClient()

  // The cleanup closes EventSource and clears every retry/watchdog timer;
  // async work also observes `closed` before applying results.
  React.useEffect(
    () =>
      startRealtimeSync(queryClient, getRelayInstancesCollection(dbClient), {
        renderCursor,
        onAccessChange: async () => {
          // A preloaded match can still hold a resource the user lost.
          // Reuse each route's normal guards and fallback destinations.
          router.clearCache()
          // The shared refresh already updates the frame. Re-running
          // its preload can join a sidebar read whose last observer
          // disappears when the new permissions hide that navigation.
          await router.invalidate({
            sync: true,
            filter: ({ routeId, status }) =>
              routeId !== "__root__" &&
              (routeId !== "/_app" || status === "notFound"),
          })
        },
      }),
    [dbClient, queryClient, renderCursor, router]
  )

  return null
})

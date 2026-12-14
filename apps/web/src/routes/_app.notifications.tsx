import * as React from "react"
import { createFileRoute } from "@tanstack/react-router"
import { z } from "zod"

import { NotificationsPage } from "@/components/notifications-page"
import { notificationsQueryOptions } from "@/lib/collections/notifications"
import { updateKinds } from "@/lib/notification-groups"
import { pageTitle } from "@/lib/page-title"
import { markNotificationsRead } from "@/server/notifications"

export const Route = createFileRoute("/_app/notifications")({
  // The notification the page opens at, for one with no page of its own.
  validateSearch: z.object({
    focus: z.uuid().optional(),
    review: z.enum(updateKinds).optional(),
  }),
  loaderDeps: ({ search }) => ({ focus: search.focus, review: search.review }),
  // Opening the page is reading the inbox, and opening it at a notification
  // is reading that one. A hover preload only warms the data; the router
  // reruns this loader when the page actually opens.
  loader: async ({ context, deps, preload }) => {
    const options = notificationsQueryOptions()
    // A grouped alert opens the offers still available, even if its
    // original first member has since been installed or skipped.
    // Join the live inbox refresh. An imperative fetch can be cancelled
    // by a simultaneous realtime invalidation while the route is loading.
    if (deps.review && !preload) {
      await context.queryClient.invalidateQueries(
        { queryKey: options.queryKey, exact: true, refetchType: "all" },
        { cancelRefetch: false }
      )
    }
    const ids = deps.focus
      ? [deps.focus]
      : deps.review && !preload
        ? (await context.queryClient.ensureQueryData(options))
            .filter(
              (row) => row.content.kind === deps.review && row.readAt === null
            )
            .map((row) => row.id)
        : undefined
    const newIds =
      preload || ids?.length === 0
        ? []
        : await markNotificationsRead({ data: ids ? { ids } : {} })
    if (newIds.length) {
      await context.queryClient.invalidateQueries({
        exact: true,
        queryKey: options.queryKey,
      })
    }
    await context.queryClient.ensureQueryData(options)
    return { newIds }
  },
  head: () => ({ meta: [{ title: pageTitle("Notifications") }] }),
  component: NotificationsRoute,
})

function NotificationsRoute() {
  const { newIds } = Route.useLoaderData()
  const { focus, review } = Route.useSearch()
  const highlighted = React.useMemo(() => new Set(newIds), [newIds])
  return (
    <NotificationsPage
      key={focus ?? review}
      review={review}
      focusId={focus ?? null}
      newIds={highlighted}
    />
  )
}

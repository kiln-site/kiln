import * as React from "react"
import { lazyRouteComponent, useRouter } from "@tanstack/react-router"

import { forkPromise, recoverPromise } from "@/effect/promise"
import { workspaceRoutes } from "@/lib/workspace-routes"

// Parts of the frame around every page that show only once opened. Each is
// its own download, so the page can start without it. What opens a part also
// calls its `preload`, on hover and focus and again as it opens: it may come
// before DeferredDownloads, or after a download that failed. Unlike with
// React.lazy, a part that has loaded renders at once instead of suspending.

export const RouteCommandDialog = lazyRouteComponent(
  () => import("@/components/route-command-dialog"),
  "RouteCommandDialog"
)

export const SidebarInstancePicker = lazyRouteComponent(
  () => import("@/components/sidebar-instance-picker"),
  "SidebarInstancePicker"
)

export const NotificationsPopoverPanel = lazyRouteComponent(
  () => import("@/components/notifications-popover-panel"),
  "NotificationsPopoverPanel"
)

/**
 * Downloads what any page may need next, one at a time while the browser is
 * idle, most likely first: the parts above, each workspace's frame, and
 * TanStack DB. One that fails downloads again when it's needed, and with data
 * saver on, each waits until then.
 */
export const DeferredDownloads = React.memo(function DeferredDownloads() {
  const router = useRouter()
  React.useEffect(() => {
    if (savesData()) return
    const downloads = [
      () => SidebarInstancePicker.preload?.(),
      () => RouteCommandDialog.preload?.(),
      () => NotificationsPopoverPanel.preload?.(),
      ...Object.values(workspaceRoutes).map(
        (id) => () => router.loadRouteChunk(router.routesById[id])
      ),
      () => import("@/lib/db"),
    ]
    let stopped = false
    forkPromise(async () => {
      for (const download of downloads) {
        await browserIdle()
        if (stopped) return
        await recoverPromise(
          async () => download(),
          () => undefined
        )
      }
    })
    return () => {
      stopped = true
    }
  }, [router])
  return null
})

function savesData() {
  const { connection } = navigator as Navigator & {
    connection?: { saveData?: boolean }
  }
  return connection?.saveData === true
}

function browserIdle() {
  return new Promise<unknown>((resolve) => {
    // Safari has no requestIdleCallback.
    if ("requestIdleCallback" in window) window.requestIdleCallback(resolve)
    else setTimeout(resolve, 500)
  })
}

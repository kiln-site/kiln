import * as React from "react"
import { useRouter } from "@tanstack/react-router"

import { showToast } from "@workspace/ui/components/sonner"

import { ensuringPromise, forkPromise, recoverPromise } from "@/effect/promise"
import { workspaceRoutes } from "@/lib/workspace-routes"

/**
 * A part of the frame around every page that shows only once opened. Each is
 * its own download, so the page can start without it. What opens a part also
 * calls its `preload`, on hover and focus: that may come before
 * DeferredDownloads.
 *
 * A part that has loaded renders at once instead of suspending, unlike with
 * React.lazy. One that can't be downloaded says so and closes, and opening it
 * again tries again: `lazyRouteComponent` would reload the page instead, and
 * lose what's typed on it.
 */
function deferredPart<Props extends object>(
  name: string,
  load: () => Promise<React.ComponentType<Props>>
) {
  let Loaded: React.ComponentType<Props> | undefined
  let loading: Promise<void> | undefined
  const download = () =>
    (loading ??= ensuringPromise(
      async () => {
        Loaded ??= await load()
      },
      () => {
        loading = undefined
      }
    ))
  function Part({
    fallback = null,
    onUnavailable,
    ...props
  }: Props & { fallback?: React.ReactNode; onUnavailable: () => void }) {
    const [, showLoaded] = React.useReducer((count: number) => count + 1, 0)
    const giveUp = React.useEffectEvent(() => {
      showToast({
        type: "error",
        message: `Could not open ${name}`,
        description: "Check your connection and try again.",
      })
      onUnavailable()
    })
    React.useEffect(() => {
      if (Loaded) return
      let wanted = true
      forkPromise(
        async () => {
          await download()
          if (wanted) showLoaded()
        },
        () => {
          if (wanted) giveUp()
        }
      )
      return () => {
        wanted = false
      }
    }, [])
    return Loaded ? <Loaded {...(props as unknown as Props)} /> : fallback
  }
  return Object.assign(Part, {
    preload: () => recoverPromise(download, () => undefined),
  })
}

export const RouteCommandDialog = deferredPart(
  "search",
  async () =>
    (await import("@/components/route-command-dialog")).RouteCommandDialog
)

export const SidebarInstancePicker = deferredPart(
  "the instance list",
  async () =>
    (await import("@/components/sidebar-instance-picker")).SidebarInstancePicker
)

export const NotificationsPopoverPanel = deferredPart(
  "notifications",
  async () =>
    (await import("@/components/notifications-popover-panel"))
      .NotificationsPopoverPanel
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
      () => SidebarInstancePicker.preload(),
      () => RouteCommandDialog.preload(),
      () => NotificationsPopoverPanel.preload(),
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

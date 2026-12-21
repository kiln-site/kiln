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
    const [Shown, setShown] = React.useState(() => Loaded)
    const giveUp = React.useEffectEvent(() => {
      showToast({
        type: "error",
        message: `Could not open ${name}`,
        description: "Check your connection and try again.",
      })
      onUnavailable()
    })
    React.useEffect(() => {
      if (Shown) return
      let wanted = true
      forkPromise(
        async () => {
          await download()
          if (wanted) setShown(() => Loaded)
        },
        () => {
          if (wanted) giveUp()
        }
      )
      return () => {
        wanted = false
      }
    }, [Shown])
    return Shown ? <Shown {...(props as unknown as Props)} /> : fallback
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
 * idle, most likely first: the parts above, each workspace's frame, TanStack
 * DB, and then the pages the sidebar links to, so a click waits only for that
 * page's data. Hovering a link loads its page too, but a quick click comes
 * before that's done. One that fails downloads again when it's needed, and
 * with data saver on, each waits until then.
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
    const run = async (download: () => unknown) => {
      await browserIdle()
      if (stopped) return
      await recoverPromise(
        async () => download(),
        () => undefined
      )
    }
    forkPromise(async () => {
      for (const download of downloads) await run(download)
      // Safari has no idle callbacks, and no way to say data is limited.
      if (stopped || !("requestIdleCallback" in window)) return
      for (const pathname of sidebarPages())
        await run(() =>
          Promise.all(
            router
              .getMatchedRoutes(pathname)[0]
              .map(async (route) => router.loadRouteChunk(route))
          )
        )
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

/**
 * The links on screen, which are the pages this person may open. A phone's
 * sidebar isn't rendered until it opens, so there only touching a link loads
 * its page, and no mobile data goes to pages nobody opens.
 */
function sidebarPages() {
  const links = document.querySelectorAll<HTMLAnchorElement>(
    '[data-slot="sidebar"] a[href^="/"]'
  )
  return new Set(Array.from(links, (link) => link.pathname))
}

function browserIdle() {
  return new Promise<unknown>((resolve) => {
    // Safari has no requestIdleCallback.
    if ("requestIdleCallback" in window) window.requestIdleCallback(resolve)
    else setTimeout(resolve, 500)
  })
}

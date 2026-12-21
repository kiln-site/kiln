import * as React from "react"
import { useRouter } from "@tanstack/react-router"

import {
  loadClientNavigation,
  markPageCommit,
  markPageMilestone,
  resolveClientNavigation,
  startClientNavigation,
  startPageOpen,
} from "@/lib/page-timing"

let hardLoadTimed = false

/**
 * Starts timing each authenticated page open: from the start of the document on
 * a fresh tab, or from the click on client navigation. Pages mark their own
 * milestones as they paint. Mounted for every page, including public ones,
 * so navigations through them are still seen.
 */
export function PageTimingMonitor() {
  const router = useRouter()
  // Started while rendering, before the page's own effects mark milestones.
  React.useState(() => {
    if (hardLoadTimed || typeof window === "undefined") return
    hardLoadTimed = true
    const leaf = router.state.matches.at(-1)
    if (!leaf) return
    startPageOpen(leaf.routeId, "hard", 0, hardLoadAttributes())
  })

  React.useLayoutEffect(() => {
    markPageCommit("shell_commit")
  }, [])

  React.useEffect(() => {
    // Preserve the historical frame measurement. React can still be
    // hydrating the route inside the shell when this fires.
    markPageMilestone("hydrated")
    const unsubscribeNavigate = router.subscribe(
      "onBeforeNavigate",
      (event) => {
        if (!event.pathChanged) return
        const path = event.toLocation.pathname
        const [routes] = router.getMatchedRoutes(path)
        startClientNavigation(path, routes.at(-1)?.id)
      }
    )
    // Loaders and route code are done; React renders the route next.
    const unsubscribeLoad = router.subscribe("onLoad", (event) =>
      loadClientNavigation(event.toLocation.pathname)
    )
    const unsubscribeResolved = router.subscribe("onResolved", (event) =>
      resolveClientNavigation(event.toLocation.pathname)
    )
    return () => {
      unsubscribeNavigate()
      unsubscribeLoad()
      unsubscribeResolved()
    }
  }, [router])

  return null
}

// What the server and network cost this load, from the browser's own
// navigation timing and Hearth's Server-Timing header.
function hardLoadAttributes(): Record<string, unknown> {
  const navigation = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined
  if (!navigation) return {}
  const firstPaint = performance.getEntriesByName(
    "first-contentful-paint",
    "paint"
  )[0]
  const serverLoad = navigation.serverTiming?.find(
    (entry) => entry.name === "load"
  )?.duration
  return {
    ...(firstPaint && { "kiln.page.fcp_ms": Math.round(firstPaint.startTime) }),
    "kiln.page.ttfb_ms": Math.round(navigation.responseStart),
    "kiln.page.document_ms": Math.round(navigation.responseEnd),
    // The HTML was parsed; module scripts may start once they arrive too.
    "kiln.page.dom_interactive_ms": Math.round(navigation.domInteractive),
    ...(serverLoad === undefined
      ? {}
      : { "kiln.page.server_load_ms": Math.round(serverLoad) }),
  }
}

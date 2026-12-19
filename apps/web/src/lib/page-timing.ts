import * as React from "react"

import { startBrowserSpan, type BrowserSpan } from "@/lib/browser-telemetry"

/**
 * How long a Hearth page takes to become useful, from the click or from
 * the start of a fresh tab: when its route resolved, its name painted, its
 * status was confirmed, and its main content was ready. Each milestone is a
 * `performance.measure` entry named `kiln:page:<milestone>`, readable in
 * devtools and by measurement scripts, and a child span of "Page open".
 *
 * Every open has an ID. Milestones are marked against the open they belong
 * to, so a page that is leaving cannot mark the one replacing it.
 */
export type PageMilestone =
  | "route"
  | "hydrated"
  | "identity"
  | "status"
  | "content"
  | "table"

type Navigation = "hard" | "client"

interface PageOpen {
  id: number
  routeId: string
  // The URL path the open is for.
  path: string
  navigation: Navigation
  startedAt: number
  // The name was in the server's HTML, so it painted with the first paint.
  identityServerRendered: boolean
  // The page reports no content milestone, though its route usually does.
  contentSkipped: boolean
  tablePending: boolean
  tableServerRendered: boolean
  requests?: PerformanceObserver
  completedRequests: number
  // When the navigations that led here began, if one was still pending.
  chainStartedAt: number
  // Requested, and painted: a page can request several in one frame.
  marked: Set<PageMilestone>
  // What a milestone found, such as which view the content was.
  details: Map<PageMilestone, Record<string, unknown>>
  recorded: Set<PageMilestone>
  span: BrowserSpan
  timeout: ReturnType<typeof setTimeout> | undefined
}

const instanceRoute = /^\/_app\/(server|db|app|relay)\//u

// Pages whose open ends at a page-specific "content" milestone. The rest end
// once their route, name, and status are on screen.
const contentRoutes = new Set([
  "/_app/server/$serverId/console",
  "/_app/server/$serverId/files",
  "/_app/server/$serverId/files/$",
  "/_app/app/$appId/files",
  "/_app/app/$appId/files/$",
  "/_app/relay/$relayId/files",
  "/_app/relay/$relayId/files/$",
])

// An open that never completes still ends, so its span is reported.
const maximumOpenMs = 30_000

let current: PageOpen | null = null
let nextId = 1
// When the earliest navigation still pending began. A navigation that starts
// before it resolves, such as a redirect, a second click, or one started by
// code, is timed from its own start and records when the chain began; the
// router does not say which of those it was.
let pendingClientStart: number | undefined
// Where the pending navigation is going; it may resolve somewhere else.
let pendingClientPath: string | undefined
const listeners = new Set<() => void>()

export function isInstanceRoute(routeId: string): boolean {
  return instanceRoute.test(routeId)
}

/** The open being timed, or 0 when none is. */
export function currentPageOpenId(): number {
  return current?.id ?? 0
}

/** The span of the open being timed, for work it waits on to nest under. */
export function currentPageOpenSpan(): BrowserSpan | undefined {
  return current?.span
}

/** Starts timing a page open; any open still running is replaced. */
export function startPageOpen(
  routeId: string,
  navigation: Navigation,
  startedAt: number,
  attributes: Record<string, unknown> = {},
  path = typeof window === "undefined" ? "" : window.location.pathname
): void {
  finishPageOpen("replaced")
  if (!routeId.startsWith("/_app/")) return
  const open: PageOpen = {
    id: nextId++,
    routeId,
    path,
    navigation,
    startedAt,
    identityServerRendered:
      navigation === "hard" &&
      typeof document !== "undefined" &&
      document.querySelector("[data-page-identity]") !== null,
    contentSkipped: false,
    tablePending: false,
    tableServerRendered: false,
    completedRequests: 0,
    chainStartedAt: startedAt,
    marked: new Set(),
    details: new Map(),
    recorded: new Set(),
    span: startBrowserSpan("Page open", {
      startedAt,
      attributes: {
        "kiln.operation": "ui.page.open",
        "kiln.page.route": routeId,
        "kiln.page.navigation": navigation,
        ...(isInstanceRoute(routeId)
          ? { "kiln.instance.kind": instanceRoute.exec(routeId)?.[1] }
          : {}),
        ...attributes,
      },
    }),
    timeout: undefined,
  }
  open.timeout = setTimeout(() => {
    if (current === open) finishPageOpen("timeout")
  }, maximumOpenMs)
  current = open
  if (navigation === "hard" && typeof document !== "undefined") {
    const table = document.querySelector<HTMLElement>("[data-page-table]")
    const state = table?.dataset.pageTable
    if (state === "loading" || state === "ready" || state === "error") {
      open.tableServerRendered = state !== "loading"
      reportTable(state, Number(table?.dataset.pageRows))
    }
  }
  if (
    typeof PerformanceObserver !== "undefined" &&
    PerformanceObserver.supportedEntryTypes.includes("resource")
  ) {
    open.requests = new PerformanceObserver((list) =>
      recordRequests(open, list.getEntries())
    )
    open.requests.observe({ type: "resource" })
  }
  notify()
}

/** A client navigation to `path` began, possibly redirecting another. */
export function startClientNavigation(
  path: string,
  routeId: string | undefined
): void {
  const startedAt = performance.now()
  const chainStartedAt = pendingClientStart ?? startedAt
  pendingClientStart = chainStartedAt
  pendingClientPath = path
  if (!routeId) {
    finishPageOpen("left")
    return
  }
  startPageOpen(
    routeId,
    "client",
    startedAt,
    { "kiln.page.chain_before_ms": Math.round(startedAt - chainStartedAt) },
    path
  )
  if (current) current.chainStartedAt = chainStartedAt
}

/**
 * A client navigation resolved at `path`. When that is not where the open
 * was going, the navigation was abandoned, such as by returning to the page
 * already shown, and the open is cancelled rather than completed.
 */
export function resolveClientNavigation(path: string): void {
  if (pendingClientStart === undefined) return
  const expected = pendingClientPath
  pendingClientStart = undefined
  pendingClientPath = undefined
  if (path !== expected) {
    finishPageOpen("cancelled")
    return
  }
  markPageMilestone("route")
  // Pages now show the new route's instance, so they may mark it.
  notify()
}

/**
 * Records a milestone of an open once, when it is next painted. Marks for an
 * open that has been replaced are ignored.
 */
export function markPageMilestone(
  milestone: PageMilestone,
  openId = currentPageOpenId(),
  details?: Record<string, unknown>
): void {
  const open = current
  if (!open || open.id !== openId || open.marked.has(milestone)) return
  open.marked.add(milestone)
  if (details) open.details.set(milestone, details)
  requestAnimationFrame(() => {
    if (current !== open) return
    // The frame's own timestamp can precede the request in a busy frame;
    // the time the callback runs, just before the paint, cannot.
    record(open, milestone, paintedTime(open, milestone, performance.now()))
    open.recorded.add(milestone)
    finishIfReady(open)
  })
}

/** The page reports no content milestone, such as an aggregate console. */
export function skipPageContent(openId: number): void {
  const open = current
  if (!open || open.id !== openId) return
  open.contentSkipped = true
  finishIfReady(open)
}

export function finishPageOpen(
  result: "ready" | "replaced" | "left" | "cancelled" | "timeout"
): void {
  const open = current
  if (!open) return
  current = null
  clearTimeout(open.timeout)
  if (open.requests) {
    recordRequests(open, open.requests.takeRecords())
    open.requests.disconnect()
    open.span.setAttribute(
      "kiln.page.requests_completed",
      open.completedRequests
    )
  }
  open.span.setAttribute("kiln.page.result", result)
  open.span.end()
  notify()
}

/** Marks a milestone of the open page once `reached` is true. */
export function usePageMilestone(milestone: PageMilestone, reached: boolean) {
  // Re-arms for each open once its route has resolved, so a header that
  // stays mounted reports for the new page, and only once it shows the new
  // page's instance rather than the previous one.
  const openId = usePageOpenId()
  React.useEffect(() => {
    if (reached && openId) markPageMilestone(milestone, openId)
  }, [milestone, openId, reached])
}

/**
 * Marks the open page's content once `reached`, as `view`, if the open is
 * for a URL path the content `shows`. A view still on screen when an open
 * for another path begins, such as the file being left, can't mark it.
 */
export function usePageContent(
  reached: boolean,
  view: string,
  shows: (path: string) => boolean
) {
  const openId = usePageOpenId()
  React.useEffect(() => {
    if (!reached || !openId || current?.id !== openId) return
    if (!shows(current.path)) return
    markPageMilestone("content", openId, { "kiln.page.content_view": view })
  }, [openId, reached, shows, view])
}

/** Declares, while `skipped`, that this page reports no content milestone. */
export function usePageContentSkipped(skipped: boolean) {
  const openId = usePageOpenId()
  React.useEffect(() => {
    if (skipped && openId) skipPageContent(openId)
  }, [openId, skipped])
}

/** The first shared table to settle, including an empty result or an error.
 * A background refresh or loading another page does not block the open. */
export function usePageTable(
  state: "loading" | "error" | "ready",
  rows: number
) {
  // Report during the commit, even on hydration when useSyncExternalStore
  // still has its server snapshot. Re-arm retained tables without a render.
  React.useLayoutEffect(() => {
    const report = () => reportTable(state, rows)
    report()
    return subscribe(report)
  }, [rows, state])
}

function reportTable(state: "loading" | "error" | "ready", rows: number) {
  const open = current
  if (!open || !resolvedPageOpenId() || open.marked.has("table")) return
  if (state === "loading") {
    open.tablePending = true
    open.span.setAttribute("kiln.page.table_loading", true)
    return
  }
  markPageMilestone("table", open.id, {
    "kiln.page.table_loading": open.tablePending,
    "kiln.page.table_ssr": open.tableServerRendered,
    "kiln.page.table_result":
      state === "error" ? "error" : rows ? "rows" : "empty",
    "kiln.page.table_rows": rows,
  })
}

// Only the function name emitted by Hearth. Resource URLs and query keys
// include request data. Keep the span count bounded even on a slow open.
function recordRequests(open: PageOpen, entries: PerformanceEntry[]) {
  for (const entry of entries) {
    const request = entry as PerformanceResourceTiming
    if (
      request.startTime < open.startedAt ||
      !request.name.startsWith(window.location.origin + "/_serverFn/")
    )
      continue
    const timing = request.serverTiming?.find((t) => t.name === "kiln-fn")
    if (!timing) continue
    open.completedRequests += 1
    if (open.completedRequests > 20) continue
    startBrowserSpan("Page request", {
      parent: open.span,
      startedAt: request.startTime,
      attributes: {
        "kiln.operation": "ui.page.request",
        "kiln.server_function": timing.description,
        "kiln.page.handler_ms": timing.duration,
        "kiln.page.response_bytes": request.encodedBodySize,
      },
    }).end(undefined, request.responseEnd)
  }
}

function usePageOpenId(): number {
  return React.useSyncExternalStore(subscribe, resolvedPageOpenId, () => 0)
}

// The open, once its page shows the route it opened: at once on a fresh
// tab, and after the route resolves on client navigation.
function resolvedPageOpenId(): number {
  const open = current
  if (!open) return 0
  return open.navigation === "hard" || open.marked.has("route") ? open.id : 0
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notify() {
  for (const listener of listeners) listener()
}

function finishIfReady(open: PageOpen) {
  if (current !== open) return
  const required: Array<PageMilestone> = [
    open.navigation === "client" ? "route" : "hydrated",
  ]
  if (isInstanceRoute(open.routeId)) required.push("identity", "status")
  if (open.tablePending || open.marked.has("table")) required.push("table")
  if (contentRoutes.has(open.routeId) && !open.contentSkipped)
    required.push("content")
  if (required.every((milestone) => open.recorded.has(milestone)))
    finishPageOpen("ready")
}

function paintedTime(
  open: PageOpen,
  milestone: PageMilestone,
  frame: number
): number {
  if (
    !(milestone === "identity" && open.identityServerRendered) &&
    !(milestone === "table" && open.tableServerRendered)
  )
    return frame
  const firstPaint = performance
    .getEntriesByType("paint")
    .find((entry) => entry.name === "first-contentful-paint")
  return firstPaint ? Math.min(firstPaint.startTime, frame) : frame
}

function record(open: PageOpen, milestone: PageMilestone, at: number) {
  const end = Math.max(open.startedAt, at)
  const details = open.details.get(milestone)
  performance.measure(`kiln:page:${milestone}`, {
    start: open.startedAt,
    end,
    detail: {
      route: open.routeId,
      navigation: open.navigation,
      chainStartedAt: open.chainStartedAt,
      ...details,
    },
  })
  open.span.setAttribute(
    `kiln.page.${milestone}_ms`,
    Math.round(end - open.startedAt)
  )
  for (const [key, value] of Object.entries(details ?? {})) {
    open.span.setAttribute(key, value)
  }
  startBrowserSpan(`Page ${milestone}`, {
    parent: open.span,
    startedAt: open.startedAt,
    attributes: { "kiln.operation": `ui.page.${milestone}`, ...details },
  }).end(undefined, end)
}

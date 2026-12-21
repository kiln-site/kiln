import * as React from "react"

import { modulesStartMark } from "@/lib/modules-start"
import { lastScriptBy, pageCost } from "@/lib/page-cost"
import { captureServerTablePaint } from "@/lib/table-timing"
import { startBrowserSpan, type BrowserSpan } from "@/lib/browser-telemetry"

/**
 * How long a Hearth page takes to become useful, from the click or from
 * the start of a fresh tab: when its route resolved, its name painted, its
 * status was confirmed, and its main content was ready. Each milestone is a
 * `performance.measure` entry named `kiln:page:<milestone>`, readable in
 * devtools and by measurement scripts. The page span carries all timings,
 * with child spans for paint milestones only. When the open ends,
 * `kiln:page:end` spans all of it and carries what it cost the main thread
 * and how much script it loaded (see page-cost.ts).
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
type Startup =
  | "client_entry"
  | "router_start"
  | "router_ready"
  | "hydrate_start"
type Commit = "shell_commit" | "table_commit"
// Read from the browser's own timeline on a fresh tab.
type Boot = "scripts_loaded" | "modules_start"
type Milestone = PageMilestone | Startup | Commit | Boot | "route_loaded"

interface PageOpen {
  id: number
  routeId: string
  // The URL path the open is for.
  path: string
  navigation: Navigation
  visit: "first" | "repeat"
  startedAt: number
  // The name was in the server's HTML, so it painted with the first paint.
  identityServerRendered: boolean
  // The page reports no content milestone, though its route usually does.
  contentSkipped: boolean
  tablePending: boolean
  tableServerRendered: boolean
  tablePaint?: ReturnType<typeof captureServerTablePaint>
  // When the navigations that led here began, if one was still pending.
  chainStartedAt: number
  // Requested, and painted: a page can request several in one frame.
  marked: Set<Milestone>
  recorded: Set<Milestone>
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
// Only completed opens count. A cancelled navigation may never load its code.
const visitedRoutes = new Set<string>()

// The router only knows which page to attribute startup to after hydration
// resolves. Preserve the original timestamps until the monitor mounts.
const startup = new Map<Startup, number>()

/** The first time a startup milestone happened, such as a first render. */
export function markPageStartup(milestone: Startup) {
  if (startup.has(milestone)) return
  startup.set(milestone, performance.now())
}

/** Layout effects run during React's commit, before the next frame. */
export function markPageCommit(milestone: Commit) {
  const open = current
  if (open?.navigation !== "hard" || open.recorded.has(milestone)) return
  record(open, milestone, performance.now())
  finishIfReady(open)
}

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
  const visit = visitedRoutes.has(routeId) ? "repeat" : "first"
  const open: PageOpen = {
    id: nextId++,
    routeId,
    path,
    navigation,
    visit,
    startedAt,
    identityServerRendered:
      navigation === "hard" &&
      typeof document !== "undefined" &&
      document.querySelector("[data-page-identity]") !== null,
    contentSkipped: false,
    tablePending: false,
    tableServerRendered: false,
    chainStartedAt: startedAt,
    marked: new Set(),
    recorded: new Set(),
    span: startBrowserSpan("Page open", {
      startedAt,
      attributes: {
        "kiln.operation": "ui.page.open",
        "kiln.page.route": routeId,
        "kiln.page.navigation": navigation,
        "kiln.page.route_visit": visit,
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
  if (navigation === "hard") {
    recordBoot(open)
    for (const [milestone, at] of startup) record(open, milestone, at)
    startup.clear()
  }
  if (navigation === "hard" && typeof document !== "undefined") {
    const table = document.querySelector<HTMLElement>("[data-page-table]")
    const state = table?.dataset.pageTable
    if (state === "loading" || state === "ready" || state === "error") {
      open.tableServerRendered = state !== "loading"
      if (table && open.tableServerRendered) {
        open.tablePaint = captureServerTablePaint(table)
      }
      reportTable(state, Number(table?.dataset.pageRows))
    }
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
 * The router loaded a client navigation's code and data for `path` and is
 * about to render it.
 */
export function loadClientNavigation(path: string): void {
  const open = current
  if (
    open?.navigation !== "client" ||
    open.path !== path ||
    pendingClientPath !== path ||
    open.recorded.has("route_loaded")
  )
    return
  record(open, "route_loaded", performance.now())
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
  requestAnimationFrame(() => {
    if (current !== open) return
    // The frame's own timestamp can precede the request in a busy frame;
    // the time the callback runs, just before the paint, cannot.
    const frame = performance.now()
    if (milestone === "table" && open.tableServerRendered) {
      recordServerTable(open, frame, details)
      return
    }
    const at =
      milestone === "identity" && open.identityServerRendered
        ? firstContentfulPaint(frame)
        : frame
    record(open, milestone, at, details)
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
  const end = performance.now()
  if (result === "ready") visitedRoutes.add(open.routeId)
  const cost = pageCost(open.startedAt, end)
  performance.measure("kiln:page:end", {
    start: open.startedAt,
    end,
    detail: {
      route: open.routeId,
      navigation: open.navigation,
      result,
      "kiln.page.route_visit": open.visit,
      ...cost,
    },
  })
  for (const [key, value] of Object.entries(cost))
    open.span.setAttribute(key, value)
  open.span.setAttribute("kiln.page.result", result)
  open.span.end(undefined, end)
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
    if (state !== "loading") markPageCommit("table_commit")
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
    "kiln.page.table_source": "frame",
    "kiln.page.table_result":
      state === "error" ? "error" : rows ? "rows" : "empty",
    "kiln.page.table_rows": rows,
  })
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
  const required: Array<Milestone> = [
    open.navigation === "client" ? "route" : "hydrated",
  ]
  if (isInstanceRoute(open.routeId)) required.push("identity", "status")
  // The server's HTML may already have painted before React reaches the
  // table. Keep the open alive through both sides of that handoff.
  if (open.tablePending || open.marked.has("table")) {
    required.push("table")
    if (open.navigation === "hard") required.push("table_commit")
  }
  if (contentRoutes.has(open.routeId) && !open.contentSkipped)
    required.push("content")
  if (required.every((milestone) => open.recorded.has(milestone)))
    finishPageOpen("ready")
}

// The browser's own record of startup before Hearth's code ran: when the
// last script that arrived first was in, and when Hearth's modules began.
function recordBoot(open: PageOpen) {
  const modulesStart = performance.getEntriesByName(modulesStartMark, "mark")[0]
  if (!modulesStart) return
  const scriptsLoaded = lastScriptBy(modulesStart.startTime)
  if (scriptsLoaded !== undefined) record(open, "scripts_loaded", scriptsLoaded)
  record(open, "modules_start", modulesStart.startTime)
}

function recordServerTable(
  open: PageOpen,
  frame: number,
  details: Record<string, unknown> | undefined
) {
  const read = (retry: boolean) => {
    if (current !== open) return
    const paint = open.tablePaint?.()
    // A warm load may reach this frame before the browser presents the
    // server HTML. Allow one more frame, keeping the original fallback.
    if (open.tablePaint && !paint && retry) {
      requestAnimationFrame(() => read(false))
      return
    }
    const at = paint ?? firstContentfulPaint(frame)
    record(open, "table", at, {
      ...details,
      "kiln.page.table_source": paint
        ? "element"
        : at < frame
          ? "fcp-estimate"
          : "frame",
    })
    finishIfReady(open)
  }
  read(true)
}

function firstContentfulPaint(frame: number) {
  const paint = performance.getEntriesByName(
    "first-contentful-paint",
    "paint"
  )[0]
  return paint ? Math.min(paint.startTime, frame) : frame
}

function record(
  open: PageOpen,
  milestone: Milestone,
  at: number,
  details?: Record<string, unknown>
) {
  open.recorded.add(milestone)
  const end = Math.max(open.startedAt, at)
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
  if (!open.marked.has(milestone)) return
  startBrowserSpan(`Page ${milestone}`, {
    parent: open.span,
    startedAt: open.startedAt,
    attributes: { "kiln.operation": `ui.page.${milestone}`, ...details },
  }).end(undefined, end)
}

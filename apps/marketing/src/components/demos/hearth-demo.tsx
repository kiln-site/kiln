import * as React from "react"

import { TooltipProvider } from "@workspace/ui/components/tooltip"

import { WorkspaceFrame } from "@/components/workspace-frame"

import {
  createStatsStore,
  type StatsStore,
} from "~/components/demos/console-stats"
import ConsoleView from "~/components/demos/console-view"
import { DemoHeader, type DemoView } from "~/components/demos/demo-header"
import { createDemoServer } from "~/components/demos/demo-server"

const FilesView = React.lazy(() => import("~/components/demos/files-view"))

// One of Hearth's pages for a game server, running in the page: the
// server's header and its Console or Files, for a simulated server. Each
// window runs its own. The console is in the page's HTML, so the server and
// the browser draw the same first frame from the same `now`.
export default function HearthDemo({
  now,
  view,
}: {
  now: number
  view: DemoView
}) {
  const [server] = React.useState(() => createDemoServer(view, now))
  const state = React.useSyncExternalStore(
    server.subscribe,
    server.getState,
    server.getState
  )
  const [statsStore] = React.useState(createStatsStore)
  const windowRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const element = windowRef.current
    return element ? server.sampleWhileVisible(element) : undefined
  }, [server])

  return (
    <TooltipProvider delayDuration={250}>
      <div className="flex flex-col gap-3">
        <div
          ref={windowRef}
          className="@container/window flex h-[40rem] flex-col overflow-hidden border border-border bg-background pb-2 text-left shadow-2xl shadow-black/40 sm:h-[44rem]"
        >
          <WorkspaceFrame
            header={<DemoHeader server={server} state={state} view={view} />}
          >
            {view === "console" ? (
              <ConsoleView
                now={now}
                running={state.observedState === "running"}
                server={server}
                statsStore={statsStore}
              />
            ) : (
              <React.Suspense fallback={<div className="flex-1 bg-card" />}>
                <FilesView />
              </React.Suspense>
            )}
          </WorkspaceFrame>
        </div>
        {view === "console" ? <ConsoleStatus statsStore={statsStore} /> : null}
      </div>
    </TooltipProvider>
  )
}

// The demo's own numbers, under the window rather than in it.
function ConsoleStatus({ statsStore }: { statsStore: StatsStore }) {
  const stats = React.useSyncExternalStore(
    statsStore.subscribe,
    statsStore.get,
    statsStore.get
  )
  return (
    <p className="type-meta flex min-h-4 flex-wrap gap-x-4 gap-y-1 font-mono text-muted-foreground tabular-nums">
      <span>
        <span className="text-foreground">
          {stats.lines.toLocaleString("en-US")}
        </span>{" "}
        lines
        {stats.loadedIn === null
          ? null
          : `, ready in ${formatMs(stats.loadedIn)}`}
      </span>
      <span role="status">
        {stats.searching ? "Searching…" : null}
        {stats.searchedIn !== null ? (
          <>
            {stats.matches.toLocaleString("en-US")} matches in{" "}
            <span className="text-primary-ink">
              {formatMs(stats.searchedIn)}
            </span>
          </>
        ) : null}
      </span>
    </p>
  )
}

function formatMs(ms: number) {
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`
}

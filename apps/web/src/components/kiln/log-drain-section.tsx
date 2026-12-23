import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link, useNavigate, useSearch } from "@tanstack/react-router"

import { Button } from "@workspace/ui/components/button"

import { RelayKindIcon } from "@/components/instance-kind-icon"
import { StatusIndicator } from "@/components/status-indicator"
import { usePersonalViewOutsideKiln } from "@/components/use-personal-view"
import {
  logDrainQueryOptions,
  logDrainRelaysQueryOptions,
} from "@/lib/query-options"
import type { LogDrainRelay, LogDrainState } from "@/server/log-drain"

// Where the installation's logs are kept beyond the containers that print
// them, on Kiln's Settings page: what it is, how each Relay is getting on,
// and the way to change it. See docs/log-drain.md.

// Loaded as they're opened, so the page doesn't carry them.
const loadDialogs = () => import("@/components/kiln/log-drain-dialogs")
const LogDrainDialog = React.lazy(async () => ({
  default: (await loadDialogs()).LogDrainDialog,
}))
const RemoveLogDrainDialog = React.lazy(async () => ({
  default: (await loadDialogs()).RemoveLogDrainDialog,
}))

/** What finds the drain in the page's search, beside its name. */
export const logDrainSearchText =
  "log drain logs loki grafana alloy observability opentelemetry otlp retention"

export const LogDrainSection = React.memo(function LogDrainSection() {
  const { data } = useQuery(logDrainQueryOptions())
  // An App's page opens this with itself chosen.
  const chosen = useSearch({
    from: "/_app/kiln/settings",
    select: (search) => search.logDrain,
  })
  const navigate = useNavigate({ from: "/kiln/settings" })
  const [open, setOpen] = React.useState<"edit" | "remove" | null>(null)
  const editing = open === "edit" || chosen !== undefined
  const close = () => {
    setOpen(null)
    if (chosen !== undefined) {
      void navigate({ replace: true, search: {} })
    }
  }
  const drain = data?.drain ?? null
  const section = React.useRef<HTMLDivElement>(null)
  const linked = chosen !== undefined
  React.useEffect(() => {
    if (linked) section.current?.scrollIntoView({ block: "center" })
  }, [linked])
  return (
    <div ref={section} className="border-b last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3">
        <div className="min-w-0 flex-1 basis-80">
          <h3 className="text-sm font-medium">Log drain</h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {data ? <Destination state={data} /> : null}
          </p>
        </div>
        {data ? (
          <div className="flex items-center gap-2">
            {drain || data.unreadable ? (
              <Button
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => setOpen("remove")}
              >
                Turn off
              </Button>
            ) : null}
            <Button
              size="sm"
              type="button"
              variant={drain ? "outline" : "default"}
              onClick={() => setOpen("edit")}
              onFocus={() => void loadDialogs()}
              onPointerEnter={() => void loadDialogs()}
            >
              {drain ? "Edit" : "Set up"}
            </Button>
          </div>
        ) : null}
      </div>
      {drain ? <LogDrainRelays wantsSystemLogs={drain.systemLogs} /> : null}
      {data && editing ? (
        <React.Suspense fallback={null}>
          <LogDrainDialog
            chosenAppId={chosen ?? null}
            drain={drain}
            onClose={close}
          />
        </React.Suspense>
      ) : null}
      {open === "remove" ? (
        <React.Suspense fallback={null}>
          <RemoveLogDrainDialog onClose={close} />
        </React.Suspense>
      ) : null}
    </div>
  )
})

function Destination({
  state: { app, drain, unreadable },
}: {
  state: LogDrainState
}) {
  const personal = usePersonalViewOutsideKiln()
  if (unreadable) {
    return <span className="text-destructive">{unreadable}</span>
  }
  if (!drain) {
    return "Docker drops a container’s oldest logs at the limit below, and the rest as the container is replaced. A log drain sends every Relay’s container and system logs to Loki, which keeps them."
  }
  const what = drain.systemLogs ? "Container and system logs" : "Container logs"
  const { destination } = drain
  return (
    <>
      {what} go to{" "}
      {destination.kind === "loki" ? (
        <span className="font-mono text-foreground">
          {new URL(destination.url).host}
        </span>
      ) : !app ? (
        "an App that was deleted"
      ) : personal ? (
        <span className="font-medium text-foreground">{app.name}</span>
      ) : (
        <Link
          className="font-medium text-foreground underline"
          params={{ appId: app.id }}
          to="/app/$appId"
        >
          {app.name}
        </Link>
      )}
      .
    </>
  )
}

// Asks the Relays every few seconds while it's shown, so it's apart from
// the rest of the page.
const LogDrainRelays = React.memo(function LogDrainRelays({
  wantsSystemLogs,
}: {
  wantsSystemLogs: boolean
}) {
  const { data: relays } = useQuery(logDrainRelaysQueryOptions())
  if (!relays?.length) return null
  return (
    <ul
      aria-label="Log drain by Relay"
      className="divide-y divide-border/60 border-t bg-background/35"
    >
      {relays.map((relay) => (
        <RelayRow
          key={relay.id}
          relay={relay}
          wantsSystemLogs={wantsSystemLogs}
        />
      ))}
    </ul>
  )
})

const states = {
  apart: { label: "Not included", tone: "neutral" },
  away: { label: "Not connected", tone: "neutral" },
  failing: { label: "Not arriving", tone: "danger" },
  off: { label: "Waiting", tone: "neutral" },
  paused: { label: "Paused", tone: "neutral" },
  sending: { label: "Sending", tone: "success" },
  waiting: { label: "Waiting for logs", tone: "info" },
} as const satisfies Record<
  LogDrainRelay["state"],
  { label: string; tone: string }
>

const RelayRow = React.memo(function RelayRow({
  relay,
  wantsSystemLogs,
}: {
  relay: LogDrainRelay
  wantsSystemLogs: boolean
}) {
  const running = relay.state === "sending" || relay.state === "failing"
  const notes = [
    ...(running && relay.sent > 0 ? [`${lines(relay.sent)} sent`] : []),
    // Counted by the batch, though the destination may have kept most of one.
    ...(relay.dropped > 0 ? [`up to ${lines(relay.dropped)} refused`] : []),
    ...(wantsSystemLogs && running && relay.systemLogs === "unavailable"
      ? ["no system logs found"]
      : []),
  ]
  return (
    <li className="px-4 py-2.5">
      <div className="flex min-h-5 items-center gap-2 text-xs">
        <RelayKindIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-medium">{relay.name}</span>
        <span className="ml-auto min-w-0 truncate text-muted-foreground tabular-nums">
          {notes.join(" · ")}
        </span>
        <StatusIndicator status={states[relay.state]} />
      </div>
      {relay.problem ? (
        <p className="mt-1 pl-5.5 text-xs leading-5 text-muted-foreground">
          {relay.problem}
        </p>
      ) : null}
    </li>
  )
})

const lines = (count: number) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "line" : "lines"}`

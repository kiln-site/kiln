import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { ChevronRight, Settings2 } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { cn } from "@workspace/ui/lib/utils"

import type { IdentityStatusPresentation } from "@/components/identity-name"
import { InfoSection } from "@/components/info-page"
import { AppKindIcon, RelayKindIcon } from "@/components/instance-kind-icon"
import { UptimeBars } from "@/components/monitoring/uptime-bars"
import {
  appUptimeStatus,
  relayReconnecting,
  relayUptimeStatus,
} from "@/components/monitoring/uptime-presentation"
import { UptimeSettingsDialog } from "@/components/monitoring/uptime-settings-dialog"
import { RelativeTime } from "@/components/relative-time"
import { StatusIndicator } from "@/components/status-indicator"
import { formatElapsed } from "@/lib/format-elapsed"
import { uptimeQueryOptions } from "@/lib/query-options"
import {
  checkedUrl,
  formatLatency,
  formatUptimeShare,
  uptimeShare,
  type AppUptime,
  type RelayUptime,
  type Uptime,
  type UptimeState,
} from "@/lib/uptime"

const stateOrder: Record<UptimeState, number> = {
  down: 0,
  unknown: 1,
  up: 2,
  paused: 3,
}

const appOrder = ({ settings, state }: AppUptime) =>
  settings.enabled ? stateOrder[state] : 4

/**
 * Whether Hearth reaches each Relay, and visitors each App, as other Relays
 * see it: what's down first.
 */
export function UptimePage() {
  const { data, isError } = useQuery(uptimeQueryOptions())
  const [changingId, setChangingId] = React.useState<string | null>(null)
  const relays = React.useMemo(
    () =>
      [...(data?.relays ?? [])].sort(
        (left, right) => stateOrder[left.state] - stateOrder[right.state]
      ),
    [data?.relays]
  )
  const apps = React.useMemo(
    () =>
      data &&
      [...data.apps].sort((left, right) => appOrder(left) - appOrder(right)),
    [data]
  )
  const changing =
    apps?.find(({ app, canManage }) => canManage && app.id === changingId) ??
    null
  // Closed for good once it's gone, or someone may no longer change it.
  if (changingId && apps && !changing) setChangingId(null)
  return (
    <div className="flex flex-col gap-4">
      {relays.length ? (
        <InfoSection
          title="Relays"
          icon={<RelayKindIcon />}
          content="flush"
          status={<Summary all={relays} />}
        >
          <div className="divide-y divide-border/60">
            {relays.map((uptime) => (
              <RelayUptimeRow key={uptime.relay.id} uptime={uptime} />
            ))}
          </div>
        </InfoSection>
      ) : null}
      <InfoSection
        title="Apps"
        icon={<AppKindIcon />}
        content="flush"
        status={apps ? <Summary all={apps} /> : null}
      >
        {!apps ? (
          isError ? (
            <Message>Could not load uptime.</Message>
          ) : (
            <Skeleton className="m-4 h-14" />
          )
        ) : apps.length ? (
          <div className="divide-y divide-border/60">
            {apps.map((uptime) => (
              <AppUptimeRow
                key={uptime.app.id}
                uptime={uptime}
                onChange={setChangingId}
              />
            ))}
          </div>
        ) : (
          <Message>
            An App shows up here a minute after it gets a domain.
          </Message>
        )}
      </InfoSection>
      {changing ? (
        <UptimeSettingsDialog
          uptime={changing}
          onOpenChange={(open) => {
            if (!open) setChangingId(null)
          }}
        />
      ) : null}
    </div>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-6 text-sm text-muted-foreground">{children}</p>
}

function Summary({ all }: { all: ReadonlyArray<Uptime> }) {
  const down = all.filter(({ state }) => state === "down").length
  const up = all.filter(({ state }) => state === "up").length
  if (!down && !up) return null
  return (
    <span
      className={cn(
        "text-xs tabular-nums",
        down ? "text-destructive" : "text-muted-foreground"
      )}
    >
      {down ? `${down} down` : `${up} up`}
    </span>
  )
}

const downFor = ({ detail, since }: Uptime) =>
  since === null
    ? detail
    : `${detail ?? "It can't be reached"} · for ${formatElapsed(Date.now() - since)}`

// Only Hearth checks a Relay, so its latency is what Hearth measured.
const RelayUptimeRow = React.memo(function RelayUptimeRow({
  uptime,
}: {
  uptime: RelayUptime
}) {
  const { detail, latencyMs, relay, since, state } = uptime
  const reconnecting = relayReconnecting(uptime)
  return (
    <UptimeRow
      id={relay.id}
      name={relay.name}
      link={
        <Link
          to="/relay/$relayId/info"
          params={{ relayId: relay.id }}
          className={nameClassName}
        >
          {relay.name}
        </Link>
      }
      status={relayUptimeStatus(uptime)}
      line={
        state === "down"
          ? downFor(uptime)
          : state === "up" && !reconnecting && since !== null
            ? `Up for ${formatElapsed(Date.now() - since)}`
            : detail
      }
      uptime={uptime}
      seen={
        state === "paused" || uptime.checkedAt === null
          ? []
          : [
              {
                detail,
                latencyMs,
                name: "Hearth",
                state: reconnecting ? "down" : state,
              },
            ]
      }
      unseen={
        state === "paused"
          ? "Hearth doesn't check it while it's paused."
          : "Hearth hasn't checked it yet."
      }
    />
  )
})

const AppUptimeRow = React.memo(function AppUptimeRow({
  onChange,
  uptime,
}: {
  onChange: (appId: string) => void
  uptime: AppUptime
}) {
  const { app, canManage, detail, settings, state, url, vantages } = uptime
  return (
    <UptimeRow
      id={app.id}
      name={app.name}
      link={
        <Link
          to="/app/$appId/info"
          params={{ appId: app.id }}
          className={nameClassName}
        >
          {app.name}
        </Link>
      }
      status={appUptimeStatus(uptime)}
      line={
        state === "down"
          ? downFor(uptime)
          : state === "unknown" && detail
            ? detail
            : url
              ? checkedUrl(url, settings).replace("https://", "")
              : "Not checked"
      }
      off={!settings.enabled}
      uptime={uptime}
      seen={vantages.map((vantage) => ({
        ...vantage,
        name:
          vantage.name ??
          (vantage.kiln ? "One of Kiln's Relays" : "Another Relay"),
        note: vantage.self ? "(its own, for want of another)" : undefined,
      }))}
      unseen="No Relay can check it right now."
      action={
        canManage ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Change how ${app.name} is checked`}
            title="Change how it's checked"
            onClick={() => onChange(app.id)}
          >
            <Settings2 />
          </Button>
        ) : null
      }
    />
  )
})

const nameClassName =
  "truncate text-[0.8125rem] font-medium hover:text-primary-ink"

/** What one that checks saw in the newest check. */
interface Seen {
  detail: string | null
  latencyMs: number | null
  name: string
  note?: string | undefined
  state: UptimeState
}

function UptimeRow({
  action,
  id,
  line,
  link,
  name,
  off = false,
  seen,
  status,
  unseen,
  uptime,
}: {
  action?: React.ReactNode
  id: string
  line: string | null
  link: React.ReactNode
  name: string
  /** Opted out, so there's nothing to open. */
  off?: boolean
  seen: ReadonlyArray<Seen>
  status: IdentityStatusPresentation
  /** Said when nothing checked it. */
  unseen: string
  uptime: Uptime
}) {
  const [open, setOpen] = React.useState(false)
  const { days, latencyMs } = uptime
  const share = uptimeShare(days)
  const detailsId = `uptime-${id}`
  return (
    <div className={cn(off && "opacity-60")}>
      <div className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-3 px-4 py-3 md:grid-cols-[1.5rem_minmax(0,1fr)_minmax(0,1.6fr)_5rem_4.5rem_2rem]">
        <button
          type="button"
          aria-controls={detailsId}
          aria-expanded={open}
          aria-label={`Checks of ${name}`}
          disabled={off}
          className="grid size-6 place-items-center text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:invisible"
          onClick={() => setOpen(!open)}
        >
          <ChevronRight
            className={cn("size-4 transition-transform", open && "rotate-90")}
          />
        </button>
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2.5">
            {link}
            <StatusIndicator status={status} />
          </div>
          {line ? (
            <p className="truncate text-xs text-muted-foreground">{line}</p>
          ) : null}
        </div>
        <UptimeBars
          buckets={days}
          span="day"
          className="max-md:col-span-3 max-md:row-start-2"
        />
        <Figure label="30 days" className="max-md:hidden">
          {share === null ? "–" : formatUptimeShare(share)}
        </Figure>
        <Figure label="Latency" className="max-md:hidden">
          {latencyMs === null ? "–" : formatLatency(latencyMs)}
        </Figure>
        <div>{action}</div>
      </div>
      {open && !off ? (
        <UptimeDetails
          id={detailsId}
          seen={seen}
          unseen={unseen}
          uptime={uptime}
        />
      ) : null}
    </div>
  )
}

function Figure({
  children,
  className,
  label,
}: {
  children: React.ReactNode
  className?: string
  label: string
}) {
  return (
    <div className={cn("text-right", className)}>
      <div className="text-[0.8125rem] font-medium tabular-nums">
        {children}
      </div>
      <div className="text-[0.6875rem] text-muted-foreground">{label}</div>
    </div>
  )
}

// The last day by the hour, and what was seen from where in the newest check.
function UptimeDetails({
  id,
  seen,
  unseen,
  uptime: { checkedAt, hours },
}: {
  id: string
  seen: ReadonlyArray<Seen>
  unseen: string
  uptime: Uptime
}) {
  return (
    <div
      id={id}
      className="grid gap-6 border-t border-border/60 bg-muted/15 px-4 py-4 md:grid-cols-2 md:pl-[3.25rem]"
    >
      <div className="min-w-0">
        <h4 className="type-technical-label mb-3 text-muted-foreground">
          Last 24 hours
        </h4>
        <UptimeBars buckets={hours} span="hour" />
      </div>
      <div className="min-w-0">
        <h4 className="type-technical-label mb-2 flex gap-2 text-muted-foreground">
          Checked from
          {checkedAt === null ? null : (
            <RelativeTime
              timestamp={checkedAt}
              className="ml-auto normal-case"
            />
          )}
        </h4>
        {seen.length ? (
          <ul className="divide-y divide-border/60">
            {seen.map(({ detail, latencyMs, name, note, state }, index) => (
              <li
                key={index}
                className="flex min-h-8 items-center gap-3 py-1 text-xs"
              >
                <span className="min-w-0 truncate">
                  {name}
                  {note ? (
                    <span className="text-muted-foreground"> {note}</span>
                  ) : null}
                </span>
                <span
                  className={cn(
                    "ml-auto shrink-0 text-right tabular-nums",
                    state === "down"
                      ? "text-destructive"
                      : "text-muted-foreground"
                  )}
                >
                  {state !== "up"
                    ? detail
                    : latencyMs === null
                      ? "Reached"
                      : formatLatency(latencyMs)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">{unseen}</p>
        )}
      </div>
    </div>
  )
}

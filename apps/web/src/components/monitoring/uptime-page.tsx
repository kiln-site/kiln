import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { ChevronRight, Globe, Settings2 } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { cn } from "@workspace/ui/lib/utils"

import { InfoSection } from "@/components/info-page"
import { UptimeBars } from "@/components/monitoring/uptime-bars"
import { uptimeStatus } from "@/components/monitoring/uptime-presentation"
import { UptimeSettingsDialog } from "@/components/monitoring/uptime-settings-dialog"
import { RelativeTime } from "@/components/relative-time"
import { StatusIndicator } from "@/components/status-indicator"
import { formatElapsed } from "@/lib/format-elapsed"
import { uptimeQueryOptions } from "@/lib/query-options"
import {
  formatUptimeShare,
  uptimeShare,
  type AppUptime,
  type UptimeState,
} from "@/lib/uptime"

const stateOrder: Record<UptimeState, number> = {
  down: 0,
  unknown: 1,
  up: 2,
  paused: 3,
}

const order = ({ settings, state }: AppUptime) =>
  settings.enabled ? stateOrder[state] : 4

/**
 * Whether each App's visitors reach it, as other Relays see it: what's down
 * first.
 */
export function UptimePage() {
  const { data, isError } = useQuery(uptimeQueryOptions())
  const [changing, setChanging] = React.useState<AppUptime | null>(null)
  const apps = React.useMemo(
    () => data && [...data].sort((left, right) => order(left) - order(right)),
    [data]
  )
  return (
    <>
      <InfoSection
        title="Uptime"
        icon={<Globe />}
        content="flush"
        status={apps ? <Summary apps={apps} /> : null}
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
              <UptimeRow
                key={uptime.app.id}
                uptime={uptime}
                onChange={setChanging}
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
            if (!open) setChanging(null)
          }}
        />
      ) : null}
    </>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-6 text-sm text-muted-foreground">{children}</p>
}

function Summary({ apps }: { apps: ReadonlyArray<AppUptime> }) {
  const down = apps.filter(({ state }) => state === "down").length
  const up = apps.filter(({ state }) => state === "up").length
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

const UptimeRow = React.memo(function UptimeRow({
  onChange,
  uptime,
}: {
  onChange: (uptime: AppUptime) => void
  uptime: AppUptime
}) {
  const [open, setOpen] = React.useState(false)
  const { app, canManage, days, detail, latencyMs, settings, since, state } =
    uptime
  const share = uptimeShare(days)
  const detailsId = `uptime-${app.id}`
  return (
    <div className={cn(!settings.enabled && "opacity-60")}>
      <div className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-3 px-4 py-3 md:grid-cols-[1.5rem_minmax(0,1fr)_minmax(0,1.6fr)_5rem_4.5rem_2rem]">
        <button
          type="button"
          aria-controls={detailsId}
          aria-expanded={open}
          aria-label={`Checks of ${app.name}`}
          disabled={!settings.enabled}
          className="grid size-6 place-items-center text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:invisible"
          onClick={() => setOpen(!open)}
        >
          <ChevronRight
            className={cn("size-4 transition-transform", open && "rotate-90")}
          />
        </button>
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2.5">
            <Link
              to="/app/$appId/info"
              params={{ appId: app.id }}
              className="truncate text-[0.8125rem] font-medium hover:text-primary-ink"
            >
              {app.name}
            </Link>
            <StatusIndicator status={uptimeStatus(uptime)} />
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {state === "down" && since !== null
              ? `${detail ?? "It can't be reached"} · for ${formatElapsed(Date.now() - since)}`
              : state === "unknown" && detail
                ? detail
                : (uptime.url?.replace("https://", "") ?? "Not checked")}
          </p>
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
          {latencyMs === null ? "–" : `${latencyMs} ms`}
        </Figure>
        <div>
          {canManage ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Change how ${app.name} is checked`}
              title="Change how it's checked"
              onClick={() => onChange(uptime)}
            >
              <Settings2 />
            </Button>
          ) : null}
        </div>
      </div>
      {open && settings.enabled ? (
        <UptimeDetails id={detailsId} uptime={uptime} />
      ) : null}
    </div>
  )
})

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

// The last day by the hour, and what each Relay saw in the newest check.
function UptimeDetails({ id, uptime }: { id: string; uptime: AppUptime }) {
  const { checkedAt, hours, vantages } = uptime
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
        {vantages.length ? (
          <ul className="divide-y divide-border/60">
            {vantages.map((vantage, index) => (
              <li
                key={vantage.relayId || index}
                className="flex min-h-8 items-center gap-3 py-1 text-xs"
              >
                <span className="min-w-0 truncate">
                  {vantage.name ?? "Another Relay"}
                  {vantage.self ? (
                    <span className="text-muted-foreground">
                      {" "}
                      (its own, for want of another)
                    </span>
                  ) : null}
                </span>
                <span
                  className={cn(
                    "ml-auto shrink-0 text-right tabular-nums",
                    vantage.state === "down"
                      ? "text-destructive"
                      : "text-muted-foreground"
                  )}
                >
                  {vantage.state === "up"
                    ? `${vantage.latencyMs ?? 0} ms`
                    : vantage.detail}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">
            No Relay is connected to check it.
          </p>
        )}
      </div>
    </div>
  )
}

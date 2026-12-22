import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { Globe, Settings2 } from "lucide-react"

import { InfoFact, InfoRailCard } from "@/components/info-page"
import { UptimeBars } from "@/components/monitoring/uptime-bars"
import {
  uptimeStatus,
  vantageSummary,
} from "@/components/monitoring/uptime-presentation"
import { UptimeSettingsDialog } from "@/components/monitoring/uptime-settings-dialog"
import { StatusIndicator } from "@/components/status-indicator"
import { appUptimeQueryOptions } from "@/lib/query-options"
import { formatUptimeShare, uptimeShare } from "@/lib/uptime"

/** An App's uptime on its Info page, once it has an address to check. */
export const AppUptimeCard = React.memo(function AppUptimeCard({
  appId,
}: {
  appId: string
}) {
  const { data: uptime } = useQuery(appUptimeQueryOptions(appId))
  const [changing, setChanging] = React.useState(false)
  if (!uptime) return null
  const share = uptimeShare(uptime.days)
  const from = vantageSummary(uptime)
  return (
    <InfoRailCard
      title={
        <Link to="/monitoring/uptime" className="hover:text-primary-ink">
          Uptime
        </Link>
      }
      icon={<Globe />}
      action={
        uptime.canManage ? (
          <button
            type="button"
            aria-label="Change how it's checked"
            title="Change how it's checked"
            className="grid size-6 place-items-center text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setChanging(true)}
          >
            <Settings2 className="size-3.5" />
          </button>
        ) : null
      }
      summary={
        uptime.settings.enabled ? (
          <UptimeBars buckets={uptime.days} span="day" className="py-3" />
        ) : null
      }
    >
      <InfoFact label="Status">
        <StatusIndicator
          status={{
            ...uptimeStatus(uptime),
            ...(uptime.detail && { detail: uptime.detail }),
          }}
        />
      </InfoFact>
      {share === null ? null : (
        <InfoFact label="Last 30 days">
          <span className="tabular-nums">{formatUptimeShare(share)}</span>
        </InfoFact>
      )}
      {uptime.latencyMs === null ? null : (
        <InfoFact label="Latency">
          <span className="tabular-nums">{uptime.latencyMs} ms</span>
        </InfoFact>
      )}
      {from ? <InfoFact label="Checked from">{from}</InfoFact> : null}
      {changing ? (
        <UptimeSettingsDialog uptime={uptime} onOpenChange={setChanging} />
      ) : null}
    </InfoRailCard>
  )
})

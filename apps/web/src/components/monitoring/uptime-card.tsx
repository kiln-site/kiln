import type * as React from "react"
import { Link } from "@tanstack/react-router"
import { Globe } from "lucide-react"

import type { IdentityStatusPresentation } from "@/components/identity-name"
import { InfoFact, InfoRailCard } from "@/components/info-page"
import { UptimeBars } from "@/components/monitoring/uptime-bars"
import { StatusIndicator } from "@/components/status-indicator"
import {
  formatLatency,
  formatUptimeShare,
  uptimeShare,
  type Uptime,
} from "@/lib/uptime"

/** An instance's uptime on its Info page, of any kind that's checked. */
export function UptimeCard({
  action,
  children,
  from,
  off = false,
  status,
  uptime,
}: {
  action?: React.ReactNode
  /** What the action opens. */
  children?: React.ReactNode
  /** Where it was last checked from. */
  from: string | null
  off?: boolean
  status: IdentityStatusPresentation
  uptime: Uptime
}) {
  const share = uptimeShare(uptime.days)
  return (
    <InfoRailCard
      title={
        <Link to="/monitoring/uptime" className="hover:text-primary-ink">
          Uptime
        </Link>
      }
      icon={<Globe />}
      action={action}
      summary={
        off ? null : (
          <UptimeBars buckets={uptime.days} span="day" className="py-3" />
        )
      }
    >
      <InfoFact label="Status">
        <StatusIndicator status={status} />
      </InfoFact>
      {share === null ? null : (
        <InfoFact label="Last 30 days">
          <span className="tabular-nums">{formatUptimeShare(share)}</span>
        </InfoFact>
      )}
      {uptime.latencyMs === null ? null : (
        <InfoFact label="Latency">
          <span className="tabular-nums">
            {formatLatency(uptime.latencyMs)}
          </span>
        </InfoFact>
      )}
      {from ? <InfoFact label="Checked from">{from}</InfoFact> : null}
      {children}
    </InfoRailCard>
  )
}

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Settings2 } from "lucide-react"

import { UptimeCard } from "@/components/monitoring/uptime-card"
import {
  appUptimeStatus,
  vantageSummary,
} from "@/components/monitoring/uptime-presentation"
import { UptimeSettingsDialog } from "@/components/monitoring/uptime-settings-dialog"
import { appUptimeQueryOptions } from "@/lib/query-options"

/** An App's uptime on its Info page, once it has an address to check. */
export const AppUptimeCard = React.memo(function AppUptimeCard({
  appId,
}: {
  appId: string
}) {
  const { data: uptime } = useQuery(appUptimeQueryOptions(appId))
  const [changing, setChanging] = React.useState(false)
  // Closed for good once someone may no longer change it.
  if (changing && !uptime?.canManage) setChanging(false)
  if (!uptime) return null
  return (
    <UptimeCard
      from={vantageSummary(uptime)}
      off={!uptime.settings.enabled}
      status={{
        ...appUptimeStatus(uptime),
        ...(uptime.detail && { detail: uptime.detail }),
      }}
      uptime={uptime}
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
    >
      {changing ? (
        <UptimeSettingsDialog uptime={uptime} onOpenChange={setChanging} />
      ) : null}
    </UptimeCard>
  )
})

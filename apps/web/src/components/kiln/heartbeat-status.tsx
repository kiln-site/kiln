import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import { RelativeTime } from "@/components/relative-time"
import { StatusIndicator } from "@/components/status-indicator"
import { kilnHeartbeatQueryOptions } from "@/lib/query-options"
import type { HeartbeatState } from "@/server/kiln-settings"

const states = {
  failing: { label: "Not arriving", tone: "danger" },
  sent: { label: "Sending", tone: "success" },
  waiting: { label: "Starting", tone: "info" },
} as const satisfies Record<
  Exclude<HeartbeatState["state"], "off">,
  { label: string; tone: string }
>

/** Whether the heartbeat is getting there, below the address it goes to. */
export const HeartbeatStatus = React.memo(function HeartbeatStatus({
  set,
}: {
  /** Whether Kiln has an address saved, unlike one it couldn't take over. */
  set: boolean
}) {
  const { data } = useQuery(kilnHeartbeatQueryOptions())
  if (!data || data.state === "off") return null
  // It was just cleared.
  if (!set && data.host !== null) return null
  return (
    <div className="border-b bg-background/35 px-4 py-2.5 last:border-b-0">
      <div className="flex min-h-5 items-center gap-2 text-xs">
        {data.host === null ? (
          <span className="min-w-0 truncate">Set in Hearth’s environment</span>
        ) : (
          <span className="min-w-0 truncate font-mono">{data.host}</span>
        )}
        <span className="ml-auto min-w-0 truncate text-muted-foreground">
          {data.sentAt === null ? null : (
            <>
              Last sent <RelativeTime timestamp={data.sentAt} />
            </>
          )}
        </span>
        <StatusIndicator status={states[data.state]} />
      </div>
      {data.problem ? (
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {data.problem}
        </p>
      ) : null}
    </div>
  )
})

import * as React from "react"
import { useQuery } from "@tanstack/react-query"

import { UptimeCard } from "@/components/monitoring/uptime-card"
import { useRelayLiveStatus } from "@/components/relay/relay-presentation"
import { relayUptimeQueryOptions } from "@/lib/query-options"
import type { RelayDirectoryEntry } from "@/lib/relay-route"

/**
 * A Relay's uptime on its Info page. Its status is the live one its header
 * shows, which a check a minute would trail.
 */
export const RelayUptimeCard = React.memo(function RelayUptimeCard({
  relay,
}: {
  relay: RelayDirectoryEntry
}) {
  const { data: uptime } = useQuery(relayUptimeQueryOptions(relay.id))
  const { connected, presentation } = useRelayLiveStatus(relay)
  if (!uptime) return null
  return (
    <UptimeCard
      from="Hearth"
      status={presentation}
      uptime={connected ? uptime : { ...uptime, latencyMs: null }}
    />
  )
})

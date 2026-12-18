import * as React from "react"
import { Tag, Users } from "lucide-react"

import { cn } from "@workspace/ui/lib/utils"

import {
  VolumeKindIcon,
  instanceKindIcons,
} from "@/components/instance-kind-icon"

export interface InstanceKindCountValues {
  apps: number
  databases: number
  instances: number
  relays: number
  /** Volumes aren't instances, and are counted only where something has them. */
  volumes?: number
  accounts?: number
  tags?: number
}

// The same icons as the infrastructure map's Relay cards.
const instanceKinds = [
  { key: "tags", icon: Tag, one: "tag", other: "tags" },
  {
    key: "relays",
    icon: instanceKindIcons.relay,
    one: "Relay",
    other: "Relays",
  },
  {
    key: "instances",
    icon: instanceKindIcons.server,
    one: "game server",
    other: "game servers",
  },
  {
    key: "apps",
    icon: instanceKindIcons.app,
    one: "App",
    other: "Apps",
  },
  {
    key: "databases",
    icon: instanceKindIcons.database,
    one: "database",
    other: "databases",
  },
  {
    key: "volumes",
    icon: VolumeKindIcon,
    one: "volume",
    other: "volumes",
  },
  { key: "accounts", icon: Users, one: "account", other: "accounts" },
] as const

/**
 * A count per kind of instance, dimmed at zero. The counts take no pointer
 * events, so a click reaches whatever sits behind or around them.
 */
export const InstanceKindCounts = React.memo(function InstanceKindCounts({
  counts,
  hideEmpty = false,
}: {
  counts: Partial<InstanceKindCountValues>
  hideEmpty?: boolean
}) {
  return instanceKinds.map(({ key, icon: Icon, one, other }) => {
    const count = counts[key]
    // Shown only where there are some, so a list without any keeps its
    // four kinds.
    if (count === undefined || ((hideEmpty || key === "volumes") && !count))
      return null
    return (
      <span
        key={key}
        title={`${count} ${count === 1 ? one : other}`}
        className={cn(
          "pointer-events-none flex items-center gap-1 tabular-nums",
          count ? "text-foreground" : "opacity-40"
        )}
      >
        <Icon className="size-3.5" aria-hidden="true" />
        {count}
        <span className="sr-only">{count === 1 ? one : other}</span>
      </span>
    )
  })
})

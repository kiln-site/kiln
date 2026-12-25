import type { InstanceKind } from "@workspace/contracts"
import type { ComponentType } from "react"
import {
  Boxes,
  BoxesLinked,
  Building2,
  Cable,
  Database,
  Globe2,
  Group,
  HardDrive,
  Layers,
  RadioTower,
  Server,
} from "lucide-react"
import type { LucideProps } from "lucide-react"

import { cn } from "@workspace/ui/lib/utils"

// Every Relay, game server, app, database, and tunnel icon takes its kind's colour
// from here. Fixed colours, so a custom accent can't change them or make two
// kinds match. Light mode takes darker shades so the icons keep their contrast,
// except Relays, which keep Kiln's default accent orange in both modes.
export const instanceKindTones = {
  relay: "text-orange-500",
  server: "text-emerald-700 dark:text-emerald-300",
  app: "text-red-600 dark:text-red-400",
  database: "text-blue-600 dark:text-blue-300",
  tunnel: "text-cyan-700 dark:text-cyan-300",
} as const satisfies Record<InstanceKind, string>

// The kind's colour wins over any colour in `className`, so every use matches.
// A volume isn't an instance, but reads as a kind of its own wherever one shows.
export function VolumeKindIcon({ className, ...props }: LucideProps) {
  return (
    <HardDrive
      className={cn(className, "text-violet-600 dark:text-violet-300")}
      {...props}
    />
  )
}

// A group is no kind of instance: it keeps instances of any kind together.
export function GroupKindIcon({ className, ...props }: LucideProps) {
  return (
    <Group
      className={cn(className, "text-amber-600 dark:text-amber-300")}
      {...props}
    />
  )
}

// Nor is the workspace that owns them.
export function WorkspaceKindIcon({ className, ...props }: LucideProps) {
  return (
    <Building2
      className={cn(className, "text-indigo-600 dark:text-indigo-300")}
      {...props}
    />
  )
}

// Every instance of any kind, as one list.
export function InstancesKindIcon({ className, ...props }: LucideProps) {
  return (
    <Layers
      className={cn(className, "text-fuchsia-600 dark:text-fuchsia-300")}
      {...props}
    />
  )
}

// What an instance is reached at is no instance either: a domain, or a port
// on its Relay. A tunnel's name takes the tunnel's own icon.
export function DomainKindIcon({ className, ...props }: LucideProps) {
  return (
    <Globe2
      className={cn(className, "text-[#9a7444] dark:text-[#ecd0a4]")}
      {...props}
    />
  )
}

export function PortKindIcon({ className, ...props }: LucideProps) {
  return (
    <Cable
      className={cn(className, "text-lime-700 dark:text-lime-300")}
      {...props}
    />
  )
}

export function RelayKindIcon({ className, ...props }: LucideProps) {
  return (
    <RadioTower className={cn(className, instanceKindTones.relay)} {...props} />
  )
}

export function ServerKindIcon({ className, ...props }: LucideProps) {
  return (
    <Server className={cn(className, instanceKindTones.server)} {...props} />
  )
}

export function AppKindIcon({ className, ...props }: LucideProps) {
  return <Boxes className={cn(className, instanceKindTones.app)} {...props} />
}

export function DatabaseKindIcon({ className, ...props }: LucideProps) {
  return (
    <Database
      className={cn(className, instanceKindTones.database)}
      {...props}
    />
  )
}

export function TunnelKindIcon({ className, ...props }: LucideProps) {
  return (
    <BoxesLinked
      className={cn(className, instanceKindTones.tunnel)}
      {...props}
    />
  )
}

export const instanceKindIcons = {
  relay: RelayKindIcon,
  server: ServerKindIcon,
  app: AppKindIcon,
  database: DatabaseKindIcon,
  tunnel: TunnelKindIcon,
} as const satisfies Record<InstanceKind, ComponentType<LucideProps>>

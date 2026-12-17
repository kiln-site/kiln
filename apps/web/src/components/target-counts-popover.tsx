import * as React from "react"
import { useNavigate } from "@tanstack/react-router"
import { useQuery } from "@tanstack/react-query"
import { UserRound } from "lucide-react"

import { cn } from "@workspace/ui/lib/utils"
import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import {
  InstanceKindCounts,
  type InstanceKindCountValues,
} from "@/components/instance-kind-counts"
import { InstancePickerContent } from "@/components/instance-picker"
import { PickerCard } from "@/components/instance-picker-field"
import { targetPickerItem } from "@/components/target-picker"
import type {
  AnyInstancePickerItem,
  InstancePickerItem,
  InstancePickerKind,
} from "@/lib/instance-picker-filters"
import { relaySnapshotQueryOptions } from "@/lib/query-options"
import type { getRelaySnapshot } from "@/server/relay"

type RelaySnapshot = Awaited<ReturnType<typeof getRelaySnapshot>>
export interface InstanceTarget {
  id: string
  kind: Exclude<InstancePickerKind, "tunnel"> | "volume"
  name: string
  /** Kiln itself, distinct from a Relay on which it runs. */
  platform?: boolean
  relayId: string
  /** Falls back to the Relay that ran it. */
  relayName?: string
}

type Account = { id: string; name: string; email: string }
export type ListedTarget = InstanceTarget | (Account & { kind: "account" })

type AccountItem = InstancePickerItem<{ kind: "account"; id: string }>
type TargetItem = AnyInstancePickerItem | AccountItem

export function accountPickerItem(
  account: Account,
  name = account.name
): AccountItem {
  return {
    identity: { kind: "account", id: account.id },
    name,
    key: "account:" + account.id,
    meta: account.email,
    searchText: account.name + " " + account.email,
    card: (
      <PickerCard
        icon={<UserRound className="size-4" />}
        name={name}
        meta={account.email}
        metaClassName="font-sans"
      />
    ),
  }
}

const countField = {
  server: "instances",
  account: "accounts",
  app: "apps",
  database: "databases",
  volume: "volumes",
  relay: "relays",
} as const

export function countTargets(
  targets: ReadonlyArray<ListedTarget>,
  counts: Partial<InstanceKindCountValues> = {
    apps: 0,
    databases: 0,
    instances: 0,
    relays: 0,
    volumes: 0,
  }
) {
  const result = { ...counts }
  for (const target of targets) {
    if (target.kind !== "account" && target.platform) continue
    const field = countField[target.kind]
    result[field] = (result[field] ?? 0) + 1
  }
  return result
}

export const TargetCountsPopover = React.memo(function TargetCountsPopover({
  counts,
  name,
  title = "Targets",
  label,
  header,
  compact = false,
  relayName = "",
  targets,
}: {
  counts: Partial<InstanceKindCountValues>
  name: string
  title?: string
  label?: React.ReactNode
  header?: React.ReactNode
  compact?: boolean
  relayName?: string
  targets: ReadonlyArray<ListedTarget>
}) {
  const [open, setOpen] = React.useState(false)
  const close = React.useCallback(() => setOpen(false), [])
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <button
          type="button"
          aria-label={
            label
              ? `${title} for ${name}`
              : `${targets.length} ${targets.length === 1 ? "target" : "targets"} for ${name}`
          }
          className={cn(
            "type-meta relative z-10 -mx-1.5 flex h-8 min-w-0 items-center gap-3 rounded-md px-1.5 text-muted-foreground transition-colors outline-none hover:bg-muted/55 focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-muted/55",
            label && "h-auto flex-col items-start gap-0.5 py-1 text-left",
            compact && "mx-0 min-h-6 justify-center px-0 py-0"
          )}
        >
          {label}
          {!compact &&
            (targets.some(
              (target) => "platform" in target && target.platform
            ) ? (
              <span className="text-foreground">
                Kiln{targets.length > 1 ? ` + ${targets.length - 1}` : ""}
              </span>
            ) : (
              <span
                className={cn(
                  "flex items-center gap-3",
                  label && "hidden max-w-full gap-2 overflow-hidden lg:flex"
                )}
              >
                <InstanceKindCounts counts={counts} />
              </span>
            ))}
        </button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        title={title}
        aria-label={title}
        align="start"
        sideOffset={6}
        className="w-72 max-w-[calc(100vw-1rem)] overflow-hidden p-0"
      >
        <TargetPicker
          title={title}
          header={header}
          relayName={relayName}
          targets={targets}
          onNavigate={close}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
})

const noSelectedTargets: ReadonlySet<string> = new Set()

const TargetPicker = React.memo(function TargetPicker({
  title,
  header,
  relayName,
  targets,
  onNavigate,
}: {
  relayName: string
  targets: ReadonlyArray<ListedTarget>
  title: string
  header?: React.ReactNode
  onNavigate: () => void
}) {
  const navigate = useNavigate()
  const { data: servers } = useQuery({
    ...relaySnapshotQueryOptions(),
    select: selectTargetServers,
    enabled: targets.some((target) => target.kind === "server"),
  })
  const items = React.useMemo(
    () =>
      targets.map((target) => targetListPickerItem(target, servers, relayName)),
    [relayName, servers, targets]
  )
  const select = React.useCallback(
    (item: TargetItem) => {
      onNavigate()
      void navigate({ href: targetListHref(item.identity) })
    },
    [navigate, onNavigate]
  )
  return (
    <InstancePickerContent
      ariaLabel={title}
      header={header}
      emptyMessage="No targets"
      favoritesFilter={false}
      includeKindGroups={false}
      items={items}
      selectedKeys={noSelectedTargets}
      onSelect={select}
    />
  )
})

function targetListPickerItem(
  target: ListedTarget,
  servers: ReadonlyMap<string, TargetServer> | undefined,
  runRelayName: string
): TargetItem {
  if (target.kind === "account") return accountPickerItem(target)
  if (target.kind === "volume") {
    return targetPickerItem({
      id: target.id,
      key: `${target.kind}:${target.relayId}:${target.id}`,
      kind: "volume",
      name: target.name,
      relayId: target.relayId,
      relayName: target.relayName ?? runRelayName,
    })
  }
  const server =
    target.kind === "server"
      ? servers?.get(`${target.relayId}:${target.id}`)
      : undefined
  const relayName = server?.relayName ?? target.relayName ?? runRelayName
  const kindLabel =
    target.kind === "server"
      ? "Game Server"
      : target.kind === "database"
        ? "Database"
        : target.kind === "app"
          ? "App"
          : target.platform
            ? "Kiln"
            : "Relay"
  return {
    identity:
      target.kind === "server"
        ? {
            brickId: server?.brickId,
            id: target.id,
            implementation: server?.implementation,
            kind: "server",
            relayId: target.relayId,
          }
        : target.kind === "relay"
          ? {
              id: target.relayId,
              kind: "relay",
              platform: target.platform,
              relayId: target.relayId,
              source: "fleet",
            }
          : { id: target.id, kind: target.kind, relayId: target.relayId },
    key: `${target.kind}:${target.relayId}:${target.id}`,
    meta: target.platform
      ? `On ${relayName}`
      : target.kind === "relay"
        ? "Relay"
        : `${server?.implementation ?? kindLabel} · ${relayName}`,
    name: server?.name ?? target.name,
    searchText: `${kindLabel} ${relayName} ${target.id}`,
  }
}

// Each workspace route takes the instance's ID. A volume has no page of its
// own: its Relay's Volumes lists it.
function targetListHref(identity: TargetItem["identity"]) {
  if (identity.kind === "account")
    return `/kiln/info/users?user=${encodeURIComponent(identity.id)}`
  if (identity.kind === "volume") {
    return `/relay/${encodeURIComponent(identity.relayId)}/volumes`
  }
  if (identity.kind === "group") return "/automations/history"
  if (identity.kind === "server") {
    return `/server/${encodeURIComponent(identity.id)}`
  }
  if (identity.kind === "database") {
    return `/db/${encodeURIComponent(identity.id)}`
  }
  if (identity.kind === "app") return `/app/${encodeURIComponent(identity.id)}`
  if (identity.kind === "tunnel") {
    return `/tunnel/${encodeURIComponent(identity.id)}`
  }
  if (identity.platform) return "/kiln/info"
  return `/relay/${encodeURIComponent(identity.relayId)}`
}

interface TargetServer {
  brickId?: string
  implementation: string
  name: string
  relayName: string
}

function selectTargetServers(snapshot: RelaySnapshot) {
  return new Map<string, TargetServer>(
    snapshot.instances.map((instance) => [
      `${instance.relayId}:${instance.id}`,
      {
        brickId: instance.brickId,
        implementation: instance.implementation,
        name: instance.name,
        relayName: instance.relayName,
      },
    ])
  )
}

import * as React from "react"
import { useNavigate } from "@tanstack/react-router"
import { useQuery } from "@tanstack/react-query"
import { UserRound } from "lucide-react"

import { useTags } from "@/components/tags"
import { resourceMembers } from "@/lib/tags"
import { scopeType } from "@workspace/contracts/instance-kind"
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
import {
  InstancePickerContent,
  InstancePickerHeaderAction,
} from "@/components/instance-picker"
import { PickerCard } from "@/components/instance-picker-field"
import { liveTagPickerItem, targetPickerItem } from "@/components/target-picker"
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
  kind: Exclude<InstancePickerKind, "tunnel"> | "volume" | "all"
  name: string
  /** Kiln itself, distinct from a Relay on which it runs. */
  platform?: boolean
  relayId: string
  /** Falls back to the Relay that ran it. */
  relayName?: string
}

type Account = { id: string; name: string; email: string }
export type TagTarget = {
  kind: "tag"
  id: string
  name: string
  members: readonly string[]
}
export function useTagTargets() {
  const { tags } = useTags()
  return React.useMemo(
    () =>
      tags.map((tag): TagTarget => ({
        id: tag.id,
        name: tag.name,
        kind: "tag",
        members: resourceMembers(tag).map((m) => m.instanceId),
      })),
    [tags]
  )
}

export type ListedTarget =
  | InstanceTarget
  | TagTarget
  | (Account & { kind: "account" })

type AccountItem = InstancePickerItem<{ kind: "account"; id: string }>
type TargetItem =
  | AnyInstancePickerItem
  | AccountItem
  | ReturnType<typeof liveTagPickerItem>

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
  tag: "tags",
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
    if (target.kind === "all" || ("platform" in target && target.platform))
      continue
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
  compact = false,
  relayName = "",
  targets,
}: {
  counts: Partial<InstanceKindCountValues>
  name: string
  title?: string
  label?: React.ReactNode
  compact?: boolean
  relayName?: string
  targets: ReadonlyArray<ListedTarget>
}) {
  const [open, setOpen] = React.useState(false)
  const close = React.useCallback(() => setOpen(false), [])
  const scope = targets.some(
    (target) => "platform" in target && target.platform
  )
    ? "Kiln"
    : targets.some((target) => target.kind === "all")
      ? "All instances"
      : null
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
            (scope ? (
              <span className="text-foreground">
                {scope}
                {targets.length > 1 ? ` + ${targets.length - 1}` : ""}
              </span>
            ) : (
              <span
                className={cn(
                  "flex items-center gap-3",
                  label && "hidden max-w-full gap-2 overflow-hidden lg:flex"
                )}
              >
                <InstanceKindCounts counts={counts} hideEmpty={!!counts.tags} />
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
        <TargetList
          title={title}
          relayName={relayName}
          targets={targets}
          onNavigate={close}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
})

const noSelectedTargets: ReadonlySet<string> = new Set()

const TargetList = React.memo(function TargetList({
  title,
  relayName,
  targets,
  onNavigate,
}: {
  relayName: string
  targets: ReadonlyArray<ListedTarget>
  title: string
  onNavigate: () => void
}) {
  const navigate = useNavigate()
  const { data: servers } = useQuery({
    ...relaySnapshotQueryOptions(),
    select: selectTargetServers,
    enabled: targets.some((target) => target.kind === "server"),
  })
  const [tagId, setTagId] = React.useState<string>()
  const tag = targets.find(
    (t): t is TagTarget => t.kind === "tag" && t.id === tagId
  )
  const items = React.useMemo(() => {
    const members = tag && new Set(tag.members)
    const tags: TargetItem[] = []
    const rows: TargetItem[] = []
    for (const target of targets) {
      if (target.kind === "tag") {
        if (!members)
          tags.push(liveTagPickerItem(target, target.members.length))
      } else if (!members || members.has(target.id)) {
        rows.push(targetListPickerItem(target, servers, relayName))
      }
    }
    return [...tags, ...rows]
  }, [relayName, servers, targets, tag])
  const select = React.useCallback(
    (item: TargetItem) => {
      if (item.identity.kind === "tag") {
        setTagId(item.identity.id)
        return
      }
      onNavigate()
      void navigate({ href: targetListHref(item.identity) })
    },
    [navigate, onNavigate]
  )
  return (
    <InstancePickerContent
      key={tag?.id ?? "all"}
      ariaLabel={title}
      header={
        tag && (
          <InstancePickerHeaderAction
            label={`← ${tag.name}`}
            selected={false}
            onClick={() => setTagId(undefined)}
          />
        )
      }
      emptyMessage={tag ? "No matching instances" : "No targets"}
      favoritesFilter={false}
      includeKindGroups={false}
      items={items}
      selectedKeys={noSelectedTargets}
      onSelect={select}
    />
  )
})

function targetListPickerItem(
  target: Exclude<ListedTarget, TagTarget>,
  servers: ReadonlyMap<string, TargetServer> | undefined,
  runRelayName: string
): TargetItem {
  if (target.kind === "account") return accountPickerItem(target)
  const server =
    target.kind === "server"
      ? servers?.get(`${target.relayId}:${target.id}`)
      : undefined
  const relayName = server?.relayName ?? target.relayName ?? runRelayName
  const row = targetPickerItem({
    id: target.id,
    key: `${target.kind}:${target.relayId}:${target.id}`,
    kind: target.platform
      ? "platform"
      : target.kind === "volume" || target.kind === "all"
        ? target.kind
        : scopeType(target.kind),
    name: server?.name ?? target.name,
    relayId: target.relayId,
    relayName,
    description: server ? `${server.implementation} · ${relayName}` : undefined,
  })
  if (server && row.identity.kind === "server") {
    row.identity = {
      ...row.identity,
      brickId: server.brickId,
      implementation: server.implementation,
    }
  }
  return row
}

// Each workspace route takes the instance's ID. A volume has no page of its
// own: its Relay's Volumes lists it.
function targetListHref(
  identity: Exclude<TargetItem["identity"], { kind: "tag" }>
) {
  if (identity.kind === "account")
    return `/kiln/users?user=${encodeURIComponent(identity.id)}`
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
  if (identity.platform) return "/kiln/system"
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

import { TagButton, tagsQuery, useTags } from "@/components/tags"
import * as React from "react"
import { useLiveSuspenseQuery } from "@tanstack/react-db"
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import {
  EllipsisVertical,
  FolderInput,
  LoaderCircle,
  LogOut,
  Play,
  Plus,
  RotateCw,
  SlidersHorizontal,
  Square,
  X,
} from "lucide-react"
import type { ResourceKind } from "@workspace/contracts"

import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import {
  AddInstanceDialogHost,
  createAddInstanceDialogStore,
} from "@/components/add-instance-dialog"
import { InfoCopyValue } from "@/components/info-page"
import { UserIdentity } from "@/components/user-identity"
import { useAppPrimaryLink } from "@/components/apps-page"
import { TailscaleLogo } from "@/components/brand-logos"
import {
  databaseAddress,
  engineProductName,
} from "@/components/database/database-presentation"
import type { AddableKind } from "@/components/brick-kinds"
import { CopyIdentifierMenuItem } from "@/components/copy-identifier-menu-item"
import {
  DataTableEmptyState,
  DataTableRowCheckbox,
  DataTableSelectAllCheckbox,
  DataTableTextCell,
  dataTablePhoneDetailCellClassName,
  dataTableRowMenuTriggerClassName,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { InstanceTableLink } from "@/components/instance-table-link"
import { InstanceStatus } from "@/components/instance-card"
import {
  InstanceFavoriteToggle,
  useInstanceFavoriteKeys,
} from "@/components/instance-favorite"
import { groupKindName } from "@/components/instance-groups/group-dialogs"
import { PowerButtons } from "@/components/instance-groups/group-page"
import { GroupIcon } from "@/components/instance-groups/group-icon"
import { GroupPickerPopover } from "@/components/instance-groups/group-picker"
import { SelectionOverlay } from "@/components/instance-groups/selection-overlay"
import { InfraSyncButton } from "@/components/infra-sync-button"
import {
  GroupKindIcon,
  InstancesKindIcon,
  instanceKindIcons,
} from "@/components/instance-kind-icon"
import { statusColumnWidth } from "@/components/instance-name-presentation"
import {
  PendingInvitationCard,
  PendingResourceInvitations,
  resourceInvitationScopeKey,
  type PendingInvitationCells,
} from "@/components/pending-resource-invitations"
import {
  WorkspaceCopyLinkButton,
  WorkspaceCopyValueButton,
} from "@/components/workspace-header"
import {
  infraAppsCollectionOptions,
  infraDatabasesCollectionOptions,
  infraServersCollectionOptions,
} from "@/lib/collections/infra-directories"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
  type DataTableInstance,
} from "@/lib/data-table"
import {
  replaceDataTableUrlSearch,
  type DataTableSearchStore,
} from "@/lib/data-table-search"
import { replaceDataTableRows } from "@/lib/data-table-source"
import { changeInstancePower } from "@/lib/instance-actions"
import { instanceFavoriteKey } from "@/lib/instance-favorites"
import { instanceStatePresentation } from "@/lib/instance-state-presentation"
import {
  infraRelayOptionsQueryOptions,
  refreshInfraTable,
} from "@/lib/infra-directory"
import {
  useInfraTableSource,
  type InfraInstanceRow,
} from "@/lib/infra-table-source"
import { canCreateGameServers } from "@/lib/navigation-destinations"
import {
  accessCapabilitiesQueryOptions,
  instanceGroupsQueryOptions,
  queryKeys,
} from "@/lib/query-options"
import { removeInstanceGroupMember } from "@/server/instance-groups"

// Every game server, App and database in one list. Filters narrow it by
// kind, status, group, Relay and favorites, kept in the address so a link
// opens the same list; what + adds follows the kind. Checking rows floats
// what can be done to them over the table's foot. Groups have their own
// page.

export const instanceStatusFilters = ["running", "stopped", "problem"] as const
export type InstanceStatusFilter = (typeof instanceStatusFilters)[number]

/** A group's ID, or `none` for instances in no group. */
export const NO_GROUP = "none"

export interface InstanceFilters {
  favorites?: boolean
  tag?: string
  group?: string
  kind?: ResourceKind
  relay?: string
  status?: InstanceStatusFilter
}

/** One instance as the list shows it, with the group it's in. */
interface InstanceEntry {
  address: string | null
  /** What it was made from: a game server's software, an App's Brick, a
   * database's engine; null for an App made from no Brick. */
  brick: string | null
  brickId?: string | null
  tags: Array<{ id: string; name: string }>
  group: EntryGroup | null
  id: string
  implementation?: string | null
  kind: ResourceKind
  name: string
  owner: InstanceOwner | null
  relayId: string
  relayName: string
  tunnelName: string | null
}
/** Who owns an instance, as its directory names them. */
interface InstanceOwner {
  id: string
  name: string
}
interface EntryGroup {
  id: string
  name: string
}
type InstanceRow = InfraInstanceRow<InstanceEntry>

const kinds = [
  { label: "All", value: undefined },
  { label: "Game servers", value: "server" },
  { label: "Apps", value: "app" },
  { label: "Databases", value: "database" },
] as const satisfies ReadonlyArray<{
  label: string
  value: ResourceKind | undefined
}>

const statusLabels = {
  problem: "Needs attention",
  running: "Running",
  stopped: "Stopped",
} as const satisfies Record<InstanceStatusFilter, string>

// What + adds on each kind, and what it says it adds.
const addKinds = {
  all: { kind: "game-server", label: "Add an instance" },
  app: { kind: "app", label: "Add an App" },
  database: { kind: "database", label: "Add a database" },
  server: { kind: "game-server", label: "Add a game server" },
} as const satisfies Record<
  ResourceKind | "all",
  { kind: AddableKind; label: string }
>

const kindOrder: Record<ResourceKind, number> = {
  server: 0,
  app: 1,
  database: 2,
}

const noKeys: ReadonlySet<string> = new Set()

const someRelayCreates = ({
  relays,
}: {
  relays: ReadonlyArray<{ canCreate: boolean }>
}) => relays.some((relay) => relay.canCreate)

// The kinds this person may add somewhere, in the order + prefers them.
function useCreatableKinds(): ReadonlyArray<AddableKind> {
  const { data: gameServers = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: canCreateGameServers,
  })
  const { data: apps = false } = useQuery({
    ...infraRelayOptionsQueryOptions("app"),
    select: someRelayCreates,
  })
  const { data: databases = false } = useQuery({
    ...infraRelayOptionsQueryOptions("database"),
    select: someRelayCreates,
  })
  return React.useMemo(
    () =>
      (
        [
          ["game-server", gameServers],
          ["app", apps],
          ["database", databases],
        ] as const
      ).flatMap(([kind, creatable]) => (creatable ? [kind] : [])),
    [apps, databases, gameServers]
  )
}

// Every instance from Hearth's own directories, with the group it's in.
function useInstanceEntries(): Array<InstanceEntry> {
  const { data: servers } = useLiveSuspenseQuery({
    query: (query) => query.from({ row: infraServersCollectionOptions }),
  })
  const { data: apps } = useLiveSuspenseQuery({
    query: (query) => query.from({ row: infraAppsCollectionOptions }),
  })
  const { data: databases } = useLiveSuspenseQuery({
    query: (query) => query.from({ row: infraDatabasesCollectionOptions }),
  })
  const {
    data: { tags },
  } = useSuspenseQuery(tagsQuery)
  const { data: groups } = useSuspenseQuery(instanceGroupsQueryOptions())
  return React.useMemo(() => {
    const tagsOf = new Map<string, InstanceEntry["tags"]>()
    for (const t of tags)
      for (const m of t.members) {
        const current = tagsOf.get(m.instanceId) ?? []
        current.push({ id: t.id, name: t.name })
        tagsOf.set(m.instanceId, current)
      }
    const groupOf = new Map<string, EntryGroup>()
    for (const group of groups) {
      for (const member of group.members) {
        groupOf.set(member.instanceId, { id: group.id, name: group.name })
      }
    }
    const base = (
      kind: ResourceKind,
      row: {
        id: string
        name?: string | null
        owner?: InstanceOwner | null
        relayId: string
        relayName?: string | null
      }
    ) => ({
      address: null,
      brick: null,
      tags: tagsOf.get(row.id) ?? [],
      group: groupOf.get(row.id) ?? null,
      id: row.id,
      kind,
      name: row.name || row.id,
      owner: row.owner ?? null,
      relayId: row.relayId,
      relayName: row.relayName || row.relayId,
      tunnelName: null,
    })
    return [
      ...servers.map((row): InstanceEntry => ({
        ...base("server", row),
        address: row.connectAddress || null,
        brick: row.implementation || row.game || null,
        brickId: row.brickId,
        implementation: row.implementation,
      })),
      ...apps.map((row): InstanceEntry => ({
        ...base("app", row),
        brick: row.brickName,
        tunnelName: row.primaryTunnelName ?? null,
      })),
      ...databases.map((row): InstanceEntry => ({
        ...base("database", row),
        address: databaseAddress(row.hostname, row),
        brick: engineProductName(row.engine),
      })),
    ].sort(
      (a, b) =>
        kindOrder[a.kind] - kindOrder[b.kind] || a.name.localeCompare(b.name)
    )
  }, [apps, databases, groups, servers, tags])
}

const entryReference = (entry: InstanceEntry) => ({
  id: entry.id,
  kind: entry.kind,
  relayId: entry.relayId,
})

function statusMatches(row: InstanceRow, status: InstanceStatusFilter) {
  const presentation = instanceStatePresentation(row.instanceState)
  switch (status) {
    case "running":
      return presentation.tone === "success"
    case "stopped":
      return presentation.label === "Stopped" || presentation.label === "Paused"
    case "problem":
      return presentation.tone === "danger"
  }
}

const filterCount = (filters: InstanceFilters) =>
  [
    filters.tag,
    filters.favorites,
    filters.group,
    filters.relay,
    filters.status,
  ].filter(Boolean).length

export function InstancesPage({
  filters,
  onFiltersChange,
  searchStore,
}: {
  filters: InstanceFilters
  onFiltersChange: (filters: InstanceFilters) => void
  searchStore: DataTableSearchStore
}) {
  const entries = useInstanceEntries()
  const { data: groups } = useSuspenseQuery(instanceGroupsQueryOptions())
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(noKeys)
  const [addStore] = React.useState(() =>
    createAddInstanceDialogStore("game-server")
  )
  const creatable = useCreatableKinds()
  const add = addKinds[filters.kind ?? "all"]
  const addKind = creatable.includes(add.kind) ? add.kind : creatable[0]

  const clearSelection = React.useCallback(() => setSelected(noKeys), [])
  const changeFilters = (next: InstanceFilters) => {
    clearSelection()
    onFiltersChange(next)
  }
  const relays = React.useMemo(() => {
    const named = new Map<string, string>()
    for (const entry of entries) named.set(entry.relayId, entry.relayName)
    return [...named]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [entries])
  const counts = React.useMemo(() => {
    const byKind = { app: 0, database: 0, server: 0 }
    for (const entry of entries) byKind[entry.kind] += 1
    return byKind
  }, [entries])

  return (
    <div className="mx-auto flex h-full min-h-[34rem] w-full max-w-[90rem] flex-col px-2 pb-3 sm:px-5 sm:pb-5">
      <DataTableWorkspace
        toolbar={
          <DataTableToolbar
            leading={<InstancesSyncButton />}
            actions={
              addKind ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      aria-label={add.label}
                      size="icon"
                      type="button"
                      onClick={() => addStore.openOn(addKind)}
                    >
                      <Plus />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{add.label}</TooltipContent>
                </Tooltip>
              ) : undefined
            }
            controls={
              <>
                <KindTabs
                  counts={counts}
                  total={entries.length}
                  value={filters.kind}
                  onChange={(kind) => changeFilters({ ...filters, kind })}
                />
                <TagButton subjects={[]} />
                <InstanceFilterMenu
                  filters={filters}
                  groups={groups}
                  relays={relays}
                  onChange={changeFilters}
                />
              </>
            }
            search={{
              ariaLabel: "Search instances",
              closeMobileWhenEmpty: true,
              id: "instance-search",
              onValueChange: replaceDataTableUrlSearch,
              placeholder: "Search instances",
              store: searchStore,
            }}
          />
        }
      >
        <ActiveFilters
          filters={filters}
          groups={groups}
          relays={relays}
          onChange={changeFilters}
        />
        <InstanceTable
          entries={entries}
          filters={filters}
          searchStore={searchStore}
          selected={selected}
          onAdd={addKind ? () => addStore.openOn(addKind) : undefined}
          onClearFilters={() => changeFilters({ kind: filters.kind })}
          onSelectedChange={setSelected}
        />
        <InstanceSelection
          entries={entries}
          selected={selected}
          onClear={clearSelection}
        />
      </DataTableWorkspace>
      {creatable.length > 0 ? <AddInstanceDialogHost store={addStore} /> : null}
    </div>
  )
}

// Asks each Relay again for every kind, and Hearth for the groups.
const InstancesSyncButton = React.memo(function InstancesSyncButton() {
  const queryClient = useQueryClient()
  const sync = React.useCallback(
    () =>
      Promise.all([
        refreshInfraTable(queryClient, "server"),
        refreshInfraTable(queryClient, "app"),
        refreshInfraTable(queryClient, "database"),
        queryClient.invalidateQueries({
          queryKey: queryKeys.instanceGroups.all,
        }),
      ]),
    [queryClient]
  )
  return <InfraSyncButton label="Sync instances" sync={sync} />
})

function KindTabs({
  counts,
  onChange,
  total,
  value,
}: {
  counts: Record<ResourceKind, number>
  onChange: (kind: ResourceKind | undefined) => void
  total: number
  value: ResourceKind | undefined
}) {
  return (
    <div
      aria-label="Kind"
      className="flex items-center rounded-lg border bg-background/40 p-0.5"
      role="tablist"
    >
      {kinds.map((option) => (
        <button
          key={option.label}
          aria-label={option.label}
          aria-selected={value === option.value}
          className={cn(
            "flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors",
            value === option.value
              ? "bg-muted font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground"
          )}
          role="tab"
          type="button"
          onClick={() => onChange(option.value)}
        >
          {option.value
            ? React.createElement(instanceKindIcons[option.value], {
                className: "size-3.5",
              })
            : null}
          <span className={cn(option.value && "hidden lg:inline")}>
            {option.label}
          </span>
          <span className="hidden text-muted-foreground tabular-nums sm:inline">
            {option.value ? counts[option.value] : total}
          </span>
        </button>
      ))}
    </div>
  )
}

function InstanceFilterMenu({
  filters,
  groups,
  onChange,
  relays,
}: {
  filters: InstanceFilters
  groups: ReadonlyArray<{ id: string; name: string }>
  onChange: (filters: InstanceFilters) => void
  relays: ReadonlyArray<{ id: string; name: string }>
}) {
  const { tags } = useTags()
  const active = filterCount(filters)
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label="Filter instances"
              className="relative shrink-0"
              type="button"
              variant={active ? "secondary" : "outline"}
            >
              <SlidersHorizontal />
              {active ? (
                <span
                  aria-hidden
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
                />
              ) : null}
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">Filter</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>Status</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={filters.status ?? "any"}
          onValueChange={(status) =>
            onChange({
              ...filters,
              status:
                status === "any" ? undefined : (status as InstanceStatusFilter),
            })
          }
        >
          <DropdownMenuRadioItem value="any">Any status</DropdownMenuRadioItem>
          {instanceStatusFilters.map((status) => (
            <DropdownMenuRadioItem key={status} value={status}>
              {statusLabels[status]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {tags.length ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Tag</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 w-56 overflow-auto">
              <DropdownMenuRadioGroup
                value={filters.tag ?? ""}
                onValueChange={(tag) =>
                  onChange({ ...filters, tag: tag || undefined })
                }
              >
                <DropdownMenuRadioItem value="">Any tag</DropdownMenuRadioItem>
                {tags.map((t) => (
                  <DropdownMenuRadioItem key={t.id} value={t.id}>
                    {t.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <GroupKindIcon />
            <span className="flex-1">Group</span>
            <span className="max-w-24 truncate text-xs text-muted-foreground">
              {groupFilterLabel(filters.group, groups) ?? "Any"}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={filters.group ?? "any"}
              onValueChange={(group) =>
                onChange({
                  ...filters,
                  group: group === "any" ? undefined : group,
                })
              }
            >
              <DropdownMenuRadioItem value="any">
                Any group
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value={NO_GROUP}>
                Not in a group
              </DropdownMenuRadioItem>
              {groups.length > 0 ? <DropdownMenuSeparator /> : null}
              {groups.map((group) => (
                <DropdownMenuRadioItem key={group.id} value={group.id}>
                  <SmallGroupIcon groupId={group.id} />
                  <span className="truncate">{group.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span className="flex-1">Relay</span>
            <span className="max-w-24 truncate text-xs text-muted-foreground">
              {relays.find((relay) => relay.id === filters.relay)?.name ??
                "Any"}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={filters.relay ?? "any"}
              onValueChange={(relay) =>
                onChange({
                  ...filters,
                  relay: relay === "any" ? undefined : relay,
                })
              }
            >
              <DropdownMenuRadioItem value="any">
                Any Relay
              </DropdownMenuRadioItem>
              {relays.map((relay) => (
                <DropdownMenuRadioItem key={relay.id} value={relay.id}>
                  <span className="truncate">{relay.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={filters.favorites ?? false}
          onCheckedChange={(favorites) =>
            onChange({ ...filters, favorites: favorites || undefined })
          }
        >
          Favorites only
        </DropdownMenuCheckboxItem>
        {active ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onChange({ kind: filters.kind })}>
              <X /> Clear filters
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function groupFilterLabel(
  group: string | undefined,
  groups: ReadonlyArray<{ id: string; name: string }>
) {
  if (!group) return undefined
  if (group === NO_GROUP) return "Not in a group"
  return groups.find((candidate) => candidate.id === group)?.name ?? "A group"
}

// The filters on, each as a chip that takes it off, under the toolbar.
function ActiveFilters({
  filters,
  groups,
  onChange,
  relays,
}: {
  filters: InstanceFilters
  groups: ReadonlyArray<{ id: string; name: string }>
  onChange: (filters: InstanceFilters) => void
  relays: ReadonlyArray<{ id: string; name: string }>
}) {
  const relayName =
    relays.find((relay) => relay.id === filters.relay)?.name ?? filters.relay
  const chips: Array<{
    icon?: boolean
    key: string
    label: string
    off: InstanceFilters
  }> = []
  const { tags } = useTags()
  if (filters.tag)
    chips.push({
      key: "tag",
      label: tags.find((t) => t.id === filters.tag)?.name ?? "Unknown tag",
      off: { tag: undefined },
    })
  if (filters.status) {
    chips.push({
      key: "status",
      label: statusLabels[filters.status],
      off: { status: undefined },
    })
  }
  if (filters.group) {
    chips.push({
      icon: true,
      key: "group",
      label: groupFilterLabel(filters.group, groups) ?? filters.group,
      off: { group: undefined },
    })
  }
  if (filters.relay) {
    chips.push({
      key: "relay",
      label: `On ${relayName}`,
      off: { relay: undefined },
    })
  }
  if (filters.favorites) {
    chips.push({
      key: "favorites",
      label: "Favorites",
      off: { favorites: undefined },
    })
  }
  if (chips.length === 0) return null
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-background/15 px-3 py-2">
      {chips.map((chip) => (
        <span
          key={chip.key}
          className="inline-flex h-6 items-center gap-1 rounded-md border bg-muted/40 pr-0.5 pl-2 text-xs"
        >
          {chip.icon ? <GroupKindIcon className="size-3.5" /> : null}
          <span className="max-w-48 truncate">{chip.label}</span>
          <button
            aria-label={`Stop filtering by ${chip.label}`}
            className="flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            type="button"
            onClick={() => onChange({ ...filters, ...chip.off })}
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      {chips.length > 1 ? (
        <button
          className="ml-1 text-xs text-muted-foreground hover:text-foreground"
          type="button"
          onClick={() => onChange({ kind: filters.kind })}
        >
          Clear all
        </button>
      ) : null}
    </div>
  )
}

const instanceColumnHelper = createDataTableColumnHelper<InstanceRow>()
const instanceSearchFields = [
  (row: InstanceRow) => row.name,
  (row: InstanceRow) => row.id,
  (row: InstanceRow) => row.brick,
  (row: InstanceRow) => groupKindName(row.kind),
  (row: InstanceRow) => row.relayName,
  (row: InstanceRow) => row.address,
  (row: InstanceRow) => row.owner?.name,
  (row: InstanceRow) => row.tunnelName,
  (row: InstanceRow) => row.group?.name,
  (row: InstanceRow) => row.tags.map((t) => t.name).join(" "),
  (row: InstanceRow) => row.instanceStatus,
] as const

const instancePendingCells: PendingInvitationCells = {
  name: (invitation) => (
    <div className="flex w-full min-w-0 items-center px-3">
      <PendingInvitationCard invitation={invitation} />
    </div>
  ),
  address: () => <DataTableTextCell monospace value="—" />,
  relay: (invitation) => <DataTableTextCell value={invitation.relayName} />,
}

const noFilters: InstanceFilters = {}
const noop = () => {}

/**
 * One group's members, as the Instances table lists them, for its dialog:
 * the same columns, without the group they're all in.
 */
export function GroupMemberTable({
  memberIds,
  onSelectedChange,
  selected,
}: {
  memberIds: ReadonlyArray<string>
  onSelectedChange: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>
  selected: ReadonlySet<string>
}) {
  const all = useInstanceEntries()
  const membersKey = memberIds.join(",")
  const entries = React.useMemo(() => {
    const members = new Set(membersKey.split(","))
    return all.filter((entry) => members.has(entry.id))
  }, [all, membersKey])
  return (
    <InstanceTable
      entries={entries}
      filters={noFilters}
      onClearFilters={noop}
      onSelectedChange={onSelectedChange}
      selected={selected}
      variant="group"
    />
  )
}

function InstanceTable({
  entries,
  filters,
  onAdd,
  onClearFilters,
  onSelectedChange,
  searchStore,
  selected,
  variant = "page",
}: {
  entries: Array<InstanceEntry>
  filters: InstanceFilters
  onAdd?: () => void
  onClearFilters: () => void
  onSelectedChange: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>
  searchStore?: DataTableSearchStore
  selected: ReadonlySet<string>
  /**
   * `group` is one group's members, in its dialog: no Group column, no
   * invitations, and short enough to draw every row.
   */
  variant?: "group" | "page"
}) {
  const live = useInfraTableSource({ rows: entries, reference: entryReference })
  const favorites = useInstanceFavoriteKeys()
  const { favorites: favoritesOnly, tag, group, kind, relay, status } = filters
  const rows = React.useMemo(
    () =>
      live.rows.filter(
        (row) =>
          (!tag || row.tags.some((t) => t.id === tag)) &&
          (!kind || row.kind === kind) &&
          (!relay || row.relayId === relay) &&
          (!group ||
            (group === NO_GROUP ? !row.group : row.group?.id === group)) &&
          (!status || statusMatches(row, status)) &&
          (!favoritesOnly || favorites.has(instanceFavoriteKey(row)))
      ),
    [favorites, favoritesOnly, tag, group, kind, live.rows, relay, status]
  )
  const filterKey = [kind, relay, tag, group, status, favoritesOnly].join(":")
  const source = React.useMemo(
    () => ({ ...replaceDataTableRows(live, rows), resetKey: filterKey }),
    [filterKey, live, rows]
  )
  const visibleResourceKeys = React.useMemo(
    () =>
      new Set(
        live.rows.map((row) => resourceInvitationScopeKey(row.relayId, row.id))
      ),
    [live.rows]
  )
  const filtered = filterCount(filters) > 0

  const [initialTableState] = React.useState(() => ({
    sorting: [{ desc: false, id: "name" }],
  }))
  const definition = React.useMemo(() => {
    const columns = instanceColumnHelper.columns([
      instanceColumnHelper.display({
        id: "selection",
        enableSorting: false,
        header: ({ table }) => (
          <DataTableSelectAllCheckbox
            ariaLabel="Select every instance shown"
            table={table}
          />
        ),
        cell: ({ row }) => (
          <DataTableRowCheckbox
            ariaLabel={`Select ${row.original.name}`}
            row={row}
          />
        ),
        meta: dataTableColumnMeta(
          { width: "2.5rem" },
          {
            cellClassName: "relative z-10 h-auto px-2",
            headerClassName: "px-2",
          }
        ),
      }),
      instanceColumnHelper.accessor((row) => row.instanceStatus, {
        id: "status",
        header: () => <span className="sr-only sm:not-sr-only">Status</span>,
        sortFn: "text",
        cell: ({ row }) => (
          <InstanceStatus
            instance={entryReference(row.original)}
            state={row.original.instanceState}
          />
        ),
        meta: dataTableColumnMeta(
          { hideBelow: "md", width: statusColumnWidth },
          { headerLabelClassName: "shrink-0 overflow-visible text-clip" }
        ),
      }),
      instanceColumnHelper.display({
        id: "favorite",
        header: () => <span className="sr-only">Favorite</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <InstanceFavoriteToggle
            id={row.original.id}
            kind={row.original.kind}
            name={row.original.name}
            relayId={row.original.relayId}
          />
        ),
        meta: dataTableColumnMeta(
          { hideBelow: "md", width: "1.75rem" },
          { cellClassName: "relative z-10 px-0", headerClassName: "px-0" }
        ),
      }),
      instanceColumnHelper.accessor((row) => row.name, {
        id: "name",
        header: "Instance",
        sortFn: "text",
        cell: ({ row }) => <InstanceLink row={row.original} />,
        meta: dataTableColumnMeta(
          {
            width: {
              base: "minmax(0,1fr)",
              md: "minmax(11rem,1fr)",
            },
          },
          { cellClassName: "px-0" }
        ),
      }),
      instanceColumnHelper.accessor(
        (row) => row.address ?? row.tunnelName ?? "",
        {
          id: "address",
          header: "Address",
          sortFn: "text",
          cell: ({ row }) => <InstanceAddress row={row.original} />,
          meta: dataTableColumnMeta(
            {
              hideBelow: "sm",
              width: { sm: "minmax(0,1fr)", xl: "minmax(9rem,1fr)" },
            },
            {
              cellClassName: cn(
                "relative z-10",
                dataTablePhoneDetailCellClassName
              ),
              headerClassName: dataTablePhoneDetailCellClassName,
            }
          ),
        }
      ),
      instanceColumnHelper.accessor(
        (row) => row.tags.map((t) => t.name).join(", "),
        {
          id: "tags",
          header: "Tags",
          sortFn: "text",
          cell: ({ row }) => <TagButton compact subjects={[row.original]} />,
          meta: dataTableColumnMeta(
            { hideBelow: "md", width: "minmax(6rem,0.8fr)" },
            { cellClassName: "relative z-10 px-1" }
          ),
        }
      ),
      instanceColumnHelper.accessor((row) => row.group?.name ?? "", {
        id: "group",
        header: "Group",
        sortFn: "text",
        cell: ({ row }) =>
          row.original.group ? (
            <GroupChip group={row.original.group} />
          ) : (
            <span className="type-meta text-muted-foreground">—</span>
          ),
        meta: dataTableColumnMeta({
          hideBelow: "lg",
          width: "minmax(8.5rem,0.8fr)",
        }),
      }),
      instanceColumnHelper.accessor((row) => row.owner?.name ?? "", {
        id: "owner",
        header: "Owner",
        sortFn: "text",
        cell: ({ row }) => <InstanceOwnerCell owner={row.original.owner} />,
        meta: dataTableColumnMeta({
          hideBelow: "lg",
          width: "minmax(8rem,0.8fr)",
        }),
      }),
      instanceColumnHelper.accessor((row) => row.relayName, {
        id: "relay",
        header: "Relay",
        sortFn: "text",
        cell: ({ row }) => (
          <span className="type-meta flex max-w-full min-w-0">
            <InfoCopyValue
              label="Relay name"
              mono={false}
              value={row.original.relayName}
            />
          </span>
        ),
        meta: dataTableColumnMeta(
          { hideBelow: "xl", width: "minmax(8.5rem,0.7fr)" },
          { cellClassName: "relative z-10" }
        ),
      }),
      instanceColumnHelper.display({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <InstanceActions inGroup={variant === "group"} row={row.original} />
        ),
        meta: dataTableColumnMeta(
          { width: "3.25rem" },
          {
            cellClassName: "relative z-10 justify-end px-0 md:px-2",
            headerClassName: "px-1 md:px-2",
          }
        ),
      }),
    ])
    return defineDataTable({
      ariaLabel: variant === "group" ? "Members" : "Instances",
      columns:
        variant === "group"
          ? columns.filter((column) => column.id !== "group")
          : columns,
      getRowId: (row) => row.id,
      model: {
        enableRowRangeSelection: true,
        enableRowSelection: true,
        enableSubRowSelection: false,
        initialState: initialTableState,
      },
      // A group's few members need neither searching nor virtualizing.
      ...(variant === "page"
        ? {
            search: { fields: instanceSearchFields },
            virtualization: true as const,
          }
        : {}),
    })
  }, [initialTableState, variant])

  return (
    <DataTable
      definition={definition}
      emptyState={({ searchActive }) =>
        entries.length === 0 ? (
          <DataTableEmptyState
            action={
              onAdd ? (
                <Button size="sm" type="button" onClick={onAdd}>
                  <Plus /> Add an instance
                </Button>
              ) : undefined
            }
            description="Game servers, Apps and databases show here."
            icon={<InstancesKindIcon className="size-6 opacity-60" />}
            title="No instances yet"
          />
        ) : (
          <DataTableEmptyState
            action={
              filtered ? (
                <Button
                  size="sm"
                  type="button"
                  variant="outline"
                  onClick={onClearFilters}
                >
                  <X /> Clear filters
                </Button>
              ) : undefined
            }
            description={
              searchActive || filtered
                ? "Try another search or filter."
                : "None of this kind yet."
            }
            title="Nothing matches"
          />
        )
      }
      leadingBody={
        variant === "group" || !searchStore ? undefined : (
          <PendingResourceInvitations
            cells={instancePendingCells}
            columns={definition.columns}
            resourceType={
              kind === "database"
                ? "database"
                : kind
                  ? "instance"
                  : ["instance", "database"]
            }
            searchStore={searchStore}
            visibleResourceKeys={visibleResourceKeys}
          />
        )
      }
      searchStore={searchStore}
      source={source}
    >
      {(table) => (
        <SelectionSync
          selected={selected}
          table={table}
          onChange={onSelectedChange}
        />
      )}
    </DataTable>
  )
}

const checkedKeys = (selection: Record<string, boolean>) =>
  Object.keys(selection).filter((key) => selection[key])

const sameKeys = (
  selection: Record<string, boolean>,
  keys: ReadonlySet<string>
) => {
  const checked = checkedKeys(selection)
  return checked.length === keys.size && checked.every((key) => keys.has(key))
}

// Keeps the table's checked rows and the page's selection the same, so the
// floating actions see them and clearing them unchecks the rows.
function SelectionSync({
  onChange,
  selected,
  table,
}: {
  onChange: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>
  selected: ReadonlySet<string>
  table: DataTableInstance<InstanceRow>
}) {
  const { rowSelection } = table.atoms
  const { setRowSelection } = table
  React.useLayoutEffect(() => {
    const subscription = rowSelection.subscribe((selection) =>
      onChange((current) =>
        sameKeys(selection, current) ? current : new Set(checkedKeys(selection))
      )
    )
    return () => subscription.unsubscribe()
  }, [onChange, rowSelection])
  React.useLayoutEffect(() => {
    if (sameKeys(rowSelection.get(), selected)) return
    setRowSelection(Object.fromEntries([...selected].map((id) => [id, true])))
  }, [rowSelection, selected, setRowSelection])
  return null
}

function InstanceSelection({
  entries,
  onClear,
  selected,
}: {
  entries: ReadonlyArray<InstanceEntry>
  onClear: () => void
  selected: ReadonlySet<string>
}) {
  const chosen = entries.filter((entry) => selected.has(entry.id))
  const grouped = chosen.filter((entry) => entry.group)
  return (
    <SelectionOverlay count={chosen.length} onClear={onClear}>
      <PowerButtons
        members={chosen.map((entry) => ({
          instanceId: entry.id,
          kind: entry.kind,
          relayId: entry.relayId,
        }))}
        size="sm"
      />
      <TagButton subjects={chosen} done={onClear} />
      <GroupPickerPopover align="center" instances={chosen} onDone={onClear}>
        <Button size="sm" type="button" variant="outline">
          <FolderInput />
          {grouped.length > 0 ? "Move to group" : "Add to group"}
        </Button>
      </GroupPickerPopover>
      {grouped.length > 0 ? (
        <RemoveFromGroupsButton instances={grouped} onDone={onClear} />
      ) : null}
    </SelectionOverlay>
  )
}

function RemoveFromGroupsButton({
  instances,
  onDone,
}: {
  instances: ReadonlyArray<InstanceEntry>
  onDone: () => void
}) {
  const queryClient = useQueryClient()
  const remove = useMutation({
    mutationFn: async () => {
      for (const instance of instances) {
        if (!instance.group) continue
        await removeInstanceGroupMember({
          data: { groupId: instance.group.id, instanceId: instance.id },
        })
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.instanceGroups.all,
      })
      showToast({
        message:
          instances.length === 1
            ? `${instances[0]!.name} is in no group now`
            : `${instances.length} instances are in no group now`,
        type: "success",
      })
      onDone()
    },
    onError: (error) =>
      showToast({
        message: "Couldn't change their groups",
        description: error.message,
        type: "error",
      }),
  })
  return (
    <Button
      disabled={remove.isPending}
      size="sm"
      type="button"
      variant="outline"
      onClick={() => remove.mutate()}
    >
      {remove.isPending ? (
        <LoaderCircle className="animate-spin" />
      ) : (
        <LogOut />
      )}
      Remove from group
    </Button>
  )
}

const powerLabels = {
  restart: "Restarting",
  start: "Starting",
  stop: "Stopping",
} as const

const InstanceActions = React.memo(function InstanceActions({
  inGroup,
  row,
}: {
  /** In its group's dialog, which it needn't offer to open. */
  inGroup: boolean
  row: InstanceRow
}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const group = row.group
  const remove = useMutation({
    mutationFn: () =>
      removeInstanceGroupMember({
        data: { groupId: group!.id, instanceId: row.id },
      }),
    onSuccess: async ({ ended }) => {
      showToast({
        message: `${row.name} left ${group!.name}`,
        description: ended
          ? "That was the last of them, so the group is gone."
          : undefined,
        type: "success",
      })
      if (ended && inGroup) await navigate({ to: "/infra/groups" })
      await queryClient.invalidateQueries({
        queryKey: queryKeys.instanceGroups.all,
      })
    },
    onError: (error) =>
      showToast({
        message: "Couldn't change the group",
        description: error.message,
        type: "error",
      }),
  })
  const power = useMutation({
    mutationFn: (action: keyof typeof powerLabels) =>
      changeInstancePower(entryReference(row), action),
    onSuccess: (_, action) =>
      showToast({
        message: `${powerLabels[action]} ${row.name}`,
        type: "success",
      }),
    onError: (error) =>
      showToast({
        message: `Couldn't change ${row.name}`,
        description: error.message,
        type: "error",
      }),
  })
  const busy = remove.isPending || power.isPending
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`Actions for ${row.name}`}
          className={cn("size-8", dataTableRowMenuTriggerClassName)}
          size="icon"
          type="button"
          variant="ghost"
        >
          {busy ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <EllipsisVertical />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem onSelect={() => power.mutate("start")}>
          <Play /> Start
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => power.mutate("restart")}>
          <RotateCw /> Restart
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => power.mutate("stop")}>
          <Square /> Stop
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <CopyIdentifierMenuItem label="ID" value={row.id} />
        {group ? (
          <>
            <DropdownMenuSeparator />
            {inGroup ? null : (
              <DropdownMenuItem asChild>
                <Link
                  params={{ groupId: group.id }}
                  to="/infra/groups/$groupId"
                >
                  <SmallGroupIcon groupId={group.id} /> Open {group.name}
                </Link>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => remove.mutate()}
            >
              <LogOut /> Remove from group
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
})

// Where each is reached, as the instance's own header shows it, to copy: a
// game server's address, an App's primary domain (a second click opens it)
// or tailnet name, and a database's address inside its Relay's network.
function InstanceAddress({ row }: { row: InstanceRow }) {
  switch (row.kind) {
    case "server": {
      if (!row.address) return <DataTableTextCell monospace value="—" />
      if (row.address.startsWith("Error:")) {
        return (
          <DataTableTextCell
            className="font-semibold text-destructive"
            monospace
            title={row.address}
            value="ERROR"
          />
        )
      }
      return (
        <AddressCell>
          <WorkspaceCopyValueButton
            label="server address"
            value={row.address}
          />
        </AddressCell>
      )
    }
    case "app":
      return <AppAddress row={row} />
    case "database":
      return row.address ? (
        <AddressCell>
          <WorkspaceCopyValueButton
            label="internal address"
            value={row.address}
          />
        </AddressCell>
      ) : (
        <DataTableTextCell monospace value="—" />
      )
  }
}

function AppAddress({ row }: { row: InstanceRow }) {
  const link = useAppPrimaryLink(row.id, row.relayId, row.tunnelName === null)
  if (row.tunnelName) {
    // Only its tailnet reaches it.
    return (
      <AddressCell>
        <TailscaleLogo className="size-3 shrink-0 text-muted-foreground" />
        <WorkspaceCopyValueButton label="tunnel name" value={row.tunnelName} />
      </AddressCell>
    )
  }
  return link ? (
    <AddressCell>
      <WorkspaceCopyLinkButton href={`https://${link}`} label="domain" />
    </AddressCell>
  ) : (
    <DataTableTextCell monospace value="—" />
  )
}

function AddressCell({ children }: { children: React.ReactNode }) {
  return (
    <span className="type-meta flex max-w-full min-w-0 items-center gap-1">
      {children}
    </span>
  )
}

// Under its name: its kind's icon and what it was made from, a game
// server's software, an App's Brick, or a database's engine.
function InstanceBrick({ row }: { row: InstanceRow }) {
  const Icon = instanceKindIcons[row.kind]
  const label = row.brick ?? groupKindName(row.kind)
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="truncate" title={label}>
        {label}
      </span>
    </span>
  )
}

function InstanceOwnerCell({ owner }: { owner: InstanceOwner | null }) {
  return owner ? (
    <UserIdentity
      avatarClassName="size-7"
      className="w-full"
      name={owner.name}
      userId={owner.id}
    />
  ) : (
    <span className="type-meta text-muted-foreground">—</span>
  )
}

// A group's icon at a menu item's or a chip's size.
function SmallGroupIcon({ groupId }: { groupId: string }) {
  return (
    <span className="grid size-4 shrink-0 place-items-center overflow-hidden rounded-sm">
      <GroupIcon className="size-3.5" groupId={groupId} />
    </span>
  )
}

function GroupChip({ group }: { group: EntryGroup }) {
  return (
    <Link
      className={cn(
        "relative z-10 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-1.5 py-0.5 text-xs transition-colors outline-none hover:border-amber-500/45 hover:bg-amber-500/10 focus-visible:ring-2 focus-visible:ring-ring/40"
      )}
      params={{ groupId: group.id }}
      to="/infra/groups/$groupId"
    >
      <SmallGroupIcon groupId={group.id} />
      <span className="truncate">{group.name}</span>
    </Link>
  )
}

function InstanceLink({ row }: { row: InstanceRow }) {
  return (
    <InstanceTableLink
      instance={{
        brickId: row.brickId ?? undefined,
        id: row.id,
        implementation: row.implementation ?? undefined,
        kind: row.kind,
        relayId: row.relayId,
      }}
      meta={<InstanceBrick row={row} />}
      name={row.name}
      state={row.instanceState}
    />
  )
}

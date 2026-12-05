import * as React from "react"
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  ArrowRight,
  EllipsisVertical,
  List,
  Pencil,
  Plus,
  UserRound,
} from "lucide-react"
import type { ResourceKind } from "@workspace/contracts"

import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { cn } from "@workspace/ui/lib/utils"

import { CopyIdentifierMenuItem } from "@/components/copy-identifier-menu-item"
import {
  DataTableEmptyState,
  dataTableRowLinkClassName,
  dataTableRowMenuTriggerClassName,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { IdentityName } from "@/components/identity-name"
import { InfraSyncButton } from "@/components/infra-sync-button"
import { RenameGroupDialog } from "@/components/instance-groups/group-dialogs"
import { GroupIcon } from "@/components/instance-groups/group-icon"
import { NewGroupPopover } from "@/components/instance-groups/group-picker"
import {
  GroupKindIcon,
  instanceKindIcons,
} from "@/components/instance-kind-icon"
import { UserIdentity } from "@/components/user-identity"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import {
  replaceDataTableUrlSearch,
  type DataTableSearchStore,
} from "@/lib/data-table-search"
import type { DataTableSource } from "@/lib/data-table-source"
import { instanceGroupsQueryOptions, queryKeys } from "@/lib/query-options"

// Every group someone can see, as a table: its name, how many of each kind
// it keeps, and who made it. A group opens as a dialog over the table; + makes
// a new one of instances checked for it.

type Group = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof instanceGroupsQueryOptions>["queryFn"]>
  >
>[number]

interface GroupRow extends Group {
  total: number
}

const kindWords = {
  app: ["App", "Apps"],
  database: ["database", "databases"],
  server: ["game server", "game servers"],
} as const satisfies Record<ResourceKind, readonly [string, string]>

const kindOrder = ["server", "app", "database"] as const

const groupColumnHelper = createDataTableColumnHelper<GroupRow>()
const groupSearchFields = [
  (row: GroupRow) => row.name,
  (row: GroupRow) => row.id,
  (row: GroupRow) => row.owner?.name,
  (row: GroupRow) =>
    row.members.map((member) => member.name ?? member.instanceId).join(" "),
] as const

export function GroupsPage({
  searchStore,
}: {
  searchStore: DataTableSearchStore
}) {
  const { data: groups, isFetching } = useSuspenseQuery(
    instanceGroupsQueryOptions()
  )
  const [renaming, setRenaming] = React.useState<Group | null>(null)

  const rows = React.useMemo(
    () =>
      groups
        .map((group): GroupRow => ({
          ...group,
          total: group.members.length + group.hidden,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [groups]
  )
  const source = React.useMemo<DataTableSource<GroupRow>>(
    () => ({ body: { kind: "ready" }, refreshing: isFetching, rows }),
    [isFetching, rows]
  )

  const [initialTableState] = React.useState(() => ({
    sorting: [{ desc: false, id: "name" }],
  }))
  const definition = React.useMemo(
    () =>
      defineDataTable({
        ariaLabel: "Groups",
        columns: groupColumnHelper.columns([
          groupColumnHelper.accessor((row) => row.name, {
            id: "name",
            header: "Group",
            sortFn: "text",
            cell: ({ row }) => <GroupName group={row.original} />,
            meta: dataTableColumnMeta(
              { width: { base: "minmax(0,1fr)", md: "minmax(0,1.4fr)" } },
              { cellClassName: "px-0" }
            ),
          }),
          groupColumnHelper.accessor((row) => row.total, {
            id: "members",
            header: "Members",
            cell: ({ row }) => <GroupMembers group={row.original} />,
            meta: dataTableColumnMeta({
              hideBelow: "sm",
              width: "minmax(9rem,0.6fr)",
            }),
          }),
          groupColumnHelper.accessor((row) => row.owner?.name ?? "", {
            id: "owner",
            header: "Owner",
            sortFn: "text",
            cell: ({ row }) => <GroupOwner group={row.original} />,
            meta: dataTableColumnMeta({
              hideBelow: "md",
              width: "minmax(0,0.8fr)",
            }),
          }),
          groupColumnHelper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            cell: ({ row }) => (
              <GroupActions
                group={row.original}
                onRename={() => setRenaming(row.original)}
              />
            ),
            meta: dataTableColumnMeta(
              { width: "3.25rem" },
              {
                cellClassName: "relative z-10 justify-end px-0 md:px-2",
                headerClassName: "px-1 md:px-2",
              }
            ),
          }),
        ]),
        getRowId: (row) => row.id,
        model: { initialState: initialTableState },
        search: { fields: groupSearchFields },
      }),
    [initialTableState]
  )

  return (
    <div className="mx-auto flex h-full min-h-[34rem] w-full max-w-[90rem] flex-col px-2 pb-3 sm:px-5 sm:pb-5">
      <DataTableWorkspace
        toolbar={
          <DataTableToolbar
            actions={
              <NewGroupPopover>
                <Button aria-label="New group" type="button">
                  <Plus />
                  <span className="hidden sm:inline">New group</span>
                </Button>
              </NewGroupPopover>
            }
            leading={<GroupsSyncButton />}
            search={{
              ariaLabel: "Search groups",
              closeMobileWhenEmpty: true,
              id: "group-search",
              onValueChange: replaceDataTableUrlSearch,
              placeholder: "Search groups and their members",
              store: searchStore,
            }}
          />
        }
      >
        <DataTable
          definition={definition}
          emptyState={({ searchActive }) =>
            searchActive ? (
              <DataTableEmptyState
                description="Try another name, or a member's."
                title="Nothing matches"
              />
            ) : (
              <DataTableEmptyState
                action={
                  <NewGroupPopover align="center">
                    <Button size="sm" type="button">
                      <Plus /> New group
                    </Button>
                  </NewGroupPopover>
                }
                description="A group keeps game servers, Apps and databases that belong together, so they're started, backed up and found together."
                icon={<GroupKindIcon className="size-6" />}
                title="No groups yet"
              />
            )
          }
          searchStore={searchStore}
          source={source}
        />
      </DataTableWorkspace>
      {renaming ? (
        <RenameGroupDialog
          group={renaming}
          onOpenChange={(open) => {
            if (!open) setRenaming(null)
          }}
        />
      ) : null}
    </div>
  )
}

const GroupsSyncButton = React.memo(function GroupsSyncButton() {
  const queryClient = useQueryClient()
  const sync = React.useCallback(
    () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.instanceGroups.all }),
    [queryClient]
  )
  return <InfraSyncButton label="Refresh groups" sync={sync} />
})

function GroupName({ group }: { group: GroupRow }) {
  return (
    <Link
      className={cn(
        dataTableRowLinkClassName,
        "group/group flex min-h-14 min-w-0 flex-1 items-center px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
      )}
      params={{ groupId: group.id }}
      preload="intent"
      to="/infra/groups/$groupId"
    >
      <IdentityName
        className="min-w-0 flex-1"
        icon={<GroupIcon groupId={group.id} />}
        meta={group.id}
        metaClassName="font-mono"
        name={group.name}
        nameAccessory={
          group.brick ? (
            <span className="hidden shrink-0 rounded-sm border border-border/70 px-1 text-[0.625rem] font-normal text-muted-foreground sm:inline">
              From a Brick
            </span>
          ) : null
        }
        nameClassName="transition-colors group-hover/group:text-primary-ink"
      />
    </Link>
  )
}

// A count per kind, as the targets columns show theirs, dimmed at zero.
function GroupMembers({ group }: { group: GroupRow }) {
  return <MemberKindCounts hidden={group.hidden} members={group.members} />
}

/** A group's members counted by kind, with those its reader can't see. */
export function MemberKindCounts({
  className,
  hidden,
  members,
}: {
  className?: string
  hidden: number
  members: ReadonlyArray<{ kind: ResourceKind }>
}) {
  const total = members.length + hidden
  return (
    <span
      aria-label={`${total} ${total === 1 ? "member" : "members"}`}
      className={cn(
        "type-meta flex min-w-0 items-center gap-3 text-muted-foreground",
        className
      )}
    >
      {kindOrder.map((kind) => {
        const Icon = instanceKindIcons[kind]
        const count = members.filter((member) => member.kind === kind).length
        return (
          <span
            key={kind}
            className={cn(
              "flex items-center gap-1 tabular-nums",
              count ? "text-foreground" : "opacity-40"
            )}
            title={`${count} ${kindWords[kind][count === 1 ? 0 : 1]}`}
          >
            <Icon aria-hidden="true" className="size-3.5" />
            {count}
          </span>
        )
      })}
      {hidden > 0 ? (
        <span className="tabular-nums" title="Members you can't see">
          +{hidden}
        </span>
      ) : null}
    </span>
  )
}

function GroupOwner({ group }: { group: GroupRow }) {
  return group.owner ? (
    <UserIdentity
      avatarClassName="size-7"
      className="w-full"
      name={group.owner.name}
      userId={group.owner.id}
    />
  ) : (
    <IdentityName
      icon={<UserRound aria-hidden="true" className="size-4" />}
      iconClassName="border-0 bg-transparent"
      name="Unknown"
    />
  )
}

function GroupActions({
  group,
  onRename,
}: {
  group: GroupRow
  onRename: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`Actions for ${group.name}`}
          className={cn("size-8", dataTableRowMenuTriggerClassName)}
          size="icon"
          type="button"
          variant="ghost"
        >
          <EllipsisVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem asChild>
          <Link params={{ groupId: group.id }} to="/infra/groups/$groupId">
            <ArrowRight /> Open group
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link search={{ group: group.id }} to="/infra/instances">
            <List /> Show in Instances
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onRename}>
          <Pencil /> Rename…
        </DropdownMenuItem>
        <CopyIdentifierMenuItem label="Group ID" value={group.id} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

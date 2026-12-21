import * as React from "react"
import { useHydrated } from "@tanstack/react-router"
import { useQuery, useSuspenseQuery } from "@tanstack/react-query"
import {
  EllipsisVertical,
  FolderOpen,
  KeyRound,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
  Unlink,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@workspace/ui/components/dropdown-menu"
import { cn } from "@workspace/ui/lib/utils"
import { BackupPasswordDialog } from "@/components/backups/backup-password-dialog"
import {
  DataTableEmptyState,
  dataTableRowMenuTriggerClassName,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { IdentityName } from "@/components/identity-name"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import { canManageApps } from "@/lib/destination-access"
import { useDataTableSearchStore } from "@/lib/data-table-search"
import {
  accessCapabilitiesQueryOptions,
  backupStorageQueryOptions,
  selectBackupRelays,
  appDestinationsQuery,
  relaySnapshotQueryOptions,
} from "@/lib/query-options"
import { AppStorageDialog, type AppAction } from "./app-storage-dialog"
import { DeleteBackupStorageDialog } from "./delete-backup-dialog"
import { DestinationEditor } from "./destination-editor"
import {
  destinationRows,
  purposes,
  type DestinationRow,
  type Capabilities,
  type BackupStorage,
  type Relay,
  type Purpose,
} from "./model"

type DialogState =
  | { action: "new" }
  | { action: "edit" | "password" | "delete" | AppAction; id: string }
type ShowDialog = (dialog: DialogState | null) => void
const columns = createDataTableColumnHelper<DestinationRow>()

function Actions({ item, show }: { item: DestinationRow; show: ShowDialog }) {
  if (
    item.kind === "local" ||
    (item.kind === "backup" && !item.canDelete && !item.canEdit)
  )
    return null
  const select = (action: Exclude<DialogState["action"], "new">) => () =>
    show({ action, id: item.id })
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={cn("size-8", dataTableRowMenuTriggerClassName)}
          aria-label={"Actions for " + item.name}
        >
          <EllipsisVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {item.kind === "backup" ? (
          <>
            {item.canEdit && (
              <DropdownMenuItem onSelect={select("edit")}>
                <Pencil />
                {item.backup.deleting
                  ? "Update credentials"
                  : "Edit destination"}
              </DropdownMenuItem>
            )}
            {item.canEdit && (
              <DropdownMenuItem onSelect={select("password")}>
                <KeyRound />
                Backup password
              </DropdownMenuItem>
            )}
            {item.canDelete && (
              <DropdownMenuItem
                variant="destructive"
                onSelect={select("delete")}
              >
                <Trash2 />
                {item.backup.deleting ? "Retry deletion" : "Delete destination"}
              </DropdownMenuItem>
            )}
          </>
        ) : (
          <>
            {!item.app.legacy && (
              <DropdownMenuItem onSelect={select("storage")}>
                <FolderOpen />
                Manage storage
              </DropdownMenuItem>
            )}
            {item.canChange && (
              <DropdownMenuItem onSelect={select("rotate")}>
                <KeyRound />
                Rotate key
              </DropdownMenuItem>
            )}
            {item.canRevoke && item.app.enabled && (
              <DropdownMenuItem onSelect={select("pause")}>
                <Pause />
                Pause access
              </DropdownMenuItem>
            )}
            {item.canChange && !item.app.enabled && (
              <DropdownMenuItem onSelect={select("resume")}>
                <Play />
                Resume access
              </DropdownMenuItem>
            )}
            {item.canRevoke && (
              <DropdownMenuItem
                variant="destructive"
                onSelect={select("forget")}
              >
                <Unlink />
                Forget destination
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function DestinationName({
  item,
  show,
}: {
  item: DestinationRow
  show: ShowDialog
}) {
  const Icon = item.icon
  const name = (
    <IdentityName
      className="min-w-0 flex-1"
      icon={<Icon className="size-4" />}
      name={item.name}
      meta={
        <>
          <span className="sm:hidden">
            {item.purpose === "app" ? "App" : "Backup"} ·{" "}
          </span>
          {item.location}
        </>
      }
    />
  )
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1" title={item.location}>
      {item.kind === "app" && !item.app.legacy ? (
        <button
          type="button"
          onClick={() => show({ action: "storage", id: item.id })}
          className="flex min-w-0 items-center gap-2 text-left hover:text-primary-ink"
        >
          {name}
          <span className="type-meta hidden shrink-0 items-center gap-1 text-muted-foreground sm:flex">
            <FolderOpen className="size-3.5" />
            {item.app.allocations.length}
          </span>
        </button>
      ) : (
        name
      )}
      {item.error && (
        <span
          className="type-meta truncate text-destructive"
          title={item.error}
        >
          {item.error}
        </span>
      )}
    </div>
  )
}

function tableDefinition(show: ShowDialog) {
  return defineDataTable({
    ariaLabel: "Destinations",
    getRowId: (row) => row.id,
    search: {
      fields: [
        (row) => row.name,
        (row) => row.location,
        (row) => row.scope,
        (row) => row.type,
        (row) => row.purpose,
        (row) => row.status,
        (row) => row.id,
      ],
    },
    columns: columns.columns([
      columns.accessor("name", {
        header: "Destination",
        sortFn: "text",
        cell: ({ row }) => <DestinationName item={row.original} show={show} />,
        meta: dataTableColumnMeta({ width: "minmax(0,1.6fr)" }),
      }),
      columns.accessor("purpose", {
        header: "Used for",
        sortFn: "text",
        cell: ({ row }) => {
          const { icon: Icon, name } = purposes.find(
            (p) => p.id === row.original.purpose
          )!
          return (
            <span className="flex items-center gap-2 text-xs">
              <Icon className="size-4 text-muted-foreground" />
              {name}
            </span>
          )
        },
        meta: dataTableColumnMeta({ hideBelow: "sm", width: "7rem" }),
      }),
      columns.accessor("type", {
        header: "Type",
        sortFn: "text",
        cell: ({ row }) => (
          <span className="truncate text-xs">{row.original.type}</span>
        ),
        meta: dataTableColumnMeta({
          hideBelow: "lg",
          width: "minmax(0,0.75fr)",
        }),
      }),
      columns.accessor("scope", {
        header: "Scope",
        sortFn: "text",
        cell: ({ row }) => (
          <span className="truncate text-xs" title={row.original.scope}>
            {row.original.scope}
          </span>
        ),
        meta: dataTableColumnMeta({
          hideBelow: "md",
          width: "minmax(0,0.8fr)",
        }),
      }),
      columns.accessor("status", {
        header: "Status",
        sortFn: "text",
        cell: ({ row }) => {
          const status = row.original.status
          return (
            <span className="flex min-w-0 items-center gap-2 text-xs">
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  status === "Enabled"
                    ? "bg-emerald-500"
                    : status === "Error"
                      ? "bg-destructive"
                      : status === "Waiting for Relay" || status === "Deleting"
                        ? "bg-amber-500"
                        : "bg-muted-foreground"
                )}
              />
              {status}
            </span>
          )
        },
        meta: dataTableColumnMeta({ width: { base: "6.5rem", md: "9rem" } }),
      }),
      columns.display({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => <Actions item={row.original} show={show} />,
        meta: dataTableColumnMeta(
          { width: "3.25rem" },
          {
            cellClassName: "relative z-10 justify-end px-0 md:px-2",
            headerClassName: "px-1 md:px-2",
          }
        ),
      }),
    ]),
  })
}

const noApps: never[] = []
export function DestinationsPage() {
  const { data: capabilities } = useSuspenseQuery(
    accessCapabilitiesQueryOptions()
  )
  const { data: backups, isFetching } = useSuspenseQuery(
    backupStorageQueryOptions()
  )
  const { data: relays } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    select: selectBackupRelays,
  })
  const {
    data: apps = noApps,
    error,
    isFetching: refreshing,
  } = useQuery({
    ...appDestinationsQuery,
    refetchInterval: (query) =>
      query.state.data?.some(
        (d) => d.pending || d.allocations.some((a) => a.pending)
      )
        ? 5000
        : false,
  })
  // A slow download can make the rendered queries stale before hydration.
  // Keep their browser-only retry and refresh states out of the first render.
  const hydrated = useHydrated()
  const updating = hydrated && (refreshing || isFetching)
  const search = useDataTableSearchStore("")
  const [purpose, setPurpose] = React.useState<Purpose | "all">("all")
  const [dialog, show] = React.useState<DialogState | null>(null)
  const definition = React.useMemo(() => tableDefinition(show), [])
  const rows = React.useMemo(
    () => destinationRows(backups, apps, relays, capabilities),
    [backups, apps, relays, capabilities]
  )
  const source = React.useMemo(
    () => ({
      body: { kind: "ready" as const },
      rows:
        purpose === "all" ? rows : rows.filter((r) => r.purpose === purpose),
      refreshing: updating,
    }),
    [rows, purpose, updating]
  )
  const create = (
    <Button
      aria-label="New destination"
      onClick={() => show({ action: "new" })}
    >
      <Plus />
      <span className="hidden sm:inline">New destination</span>
    </Button>
  )
  return (
    <div className="mx-auto flex h-full min-h-[23rem] w-full max-w-[90rem] flex-col gap-2 px-3 pb-5 sm:px-5">
      {hydrated && error && (
        <p role="alert" className="text-xs text-destructive">
          Couldn’t load App destinations. {error.message}
        </p>
      )}
      <DataTableWorkspace
        toolbar={
          <DataTableToolbar
            search={{
              store: search,
              ariaLabel: "Search destinations",
              placeholder: "Search destinations…",
              closeMobileWhenEmpty: true,
            }}
            controls={
              <div className="flex gap-1 rounded-lg border bg-background/50 p-0.5">
                {[{ id: "all", name: "All" } as const, ...purposes].map((p) => (
                  <Button
                    key={p.id}
                    type="button"
                    variant={p.id === purpose ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={p.id === purpose}
                    onClick={() => setPurpose(p.id)}
                  >
                    {p.name}
                  </Button>
                ))}
              </div>
            }
            actions={create}
          />
        }
      >
        <DataTable
          definition={definition}
          source={source}
          searchStore={search}
          emptyState={({ searchActive }) =>
            searchActive ? (
              <DataTableEmptyState
                title="No matches"
                description="Try another name, Relay or storage type."
              />
            ) : (
              <DataTableEmptyState
                title="No App destinations"
                description="Add a destination to give Apps private storage through a trusted Relay."
                action={
                  <Button onClick={() => show({ action: "new" })}>
                    <Plus />
                    New destination
                  </Button>
                }
              />
            )
          }
        />
      </DataTableWorkspace>
      {dialog && (
        <DestinationDialog
          dialog={dialog}
          show={show}
          rows={rows}
          initialPurpose={purpose === "app" ? "app" : "backup"}
          backups={backups}
          capabilities={capabilities}
          relays={relays}
        />
      )}
    </div>
  )
}

function DestinationDialog({
  dialog,
  show,
  rows,
  initialPurpose,
  backups,
  capabilities,
  relays,
}: {
  dialog: DialogState
  show: ShowDialog
  rows: DestinationRow[]
  initialPurpose: Purpose
  backups: BackupStorage[]
  capabilities: Capabilities
  relays: Relay[]
}) {
  const current =
    dialog.action === "new" ? null : rows.find((r) => r.id === dialog.id)
  const close = () => show(null)
  switch (dialog.action) {
    case "edit":
    case "new":
      if (dialog.action === "edit" && current?.kind !== "backup") return null
      return (
        <DestinationEditor
          initialPurpose={initialPurpose}
          existing={current?.kind === "backup" ? current.backup : undefined}
          backups={backups}
          admin={capabilities.isPlatformAdmin}
          manager={capabilities.canManageBackupStorage}
          relays={relays.filter((r) => canManageApps(capabilities, r.relayId))}
          onClose={close}
          onAdded={(id) => show({ action: "password", id })}
        />
      )
    case "delete":
      return (
        current?.kind === "backup" && (
          <DeleteBackupStorageDialog
            destination={current.backup}
            open
            onOpenChange={(open) => {
              if (!open) close()
            }}
          />
        )
      )
    case "password":
      return (
        current?.kind === "backup" && (
          <BackupPasswordDialog destination={current.backup} onClose={close} />
        )
      )
    default:
      return (
        current?.kind === "app" && (
          <AppStorageDialog
            action={dialog.action}
            app={current.app}
            onClose={close}
          />
        )
      )
  }
}

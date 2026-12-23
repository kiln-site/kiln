import * as React from "react"
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query"
import { registryLabel } from "@workspace/contracts/registry-logins"
import { Container, KeyRound, Pencil, Plus, Trash2 } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import {
  DataTableActionGroup,
  DataTableEmptyState,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { IdentityName } from "@/components/identity-name"
import { InfraSyncButton } from "@/components/infra-sync-button"
import { WorkspacePage } from "@/components/workspace-page"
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
import {
  queryKeys,
  registryLoginsQueryOptions,
  relaySnapshotQueryOptions,
  selectBackupRelays,
} from "@/lib/query-options"
import type { RegistryLoginView } from "@/lib/registry-logins"

type OpenDialog =
  | { kind: "add" }
  | { kind: "delete" | "edit"; login: RegistryLoginView }

interface LoginRow {
  login: RegistryLoginView
  relays: string
}

// The dialogs load on first use.
const loadDialogs = () =>
  import("@/components/registries/registry-login-dialogs")
const RegistryLoginDialog = React.lazy(() =>
  loadDialogs().then((module) => ({ default: module.RegistryLoginDialog }))
)
const DeleteRegistryLoginDialog = React.lazy(() =>
  loadDialogs().then((module) => ({
    default: module.DeleteRegistryLoginDialog,
  }))
)

const columnHelper = createDataTableColumnHelper<LoginRow>()
const searchFields = [
  ({ login }: LoginRow) => login.name,
  ({ login }: LoginRow) => login.registry,
  ({ login }: LoginRow) => registryLabel(login.registry),
  ({ login }: LoginRow) => login.username,
  ({ relays }: LoginRow) => relays,
] as const

const tableDefinition = (onDialog: (dialog: OpenDialog) => void) =>
  defineDataTable({
    ariaLabel: "Registry logins",
    columns: columnHelper.columns([
      columnHelper.accessor(({ login }) => login.name, {
        id: "name",
        header: "Login",
        sortFn: "text",
        cell: ({ row }) => (
          <IdentityName
            icon={<KeyRound className="size-4" aria-hidden="true" />}
            meta={row.original.login.username}
            name={row.original.login.name}
          />
        ),
        meta: dataTableColumnMeta({ width: "minmax(0,1fr)" }),
      }),
      columnHelper.accessor(({ login }) => registryLabel(login.registry), {
        id: "registry",
        header: "Registry",
        sortFn: "text",
        cell: ({ row }) => (
          <span className="type-meta truncate font-mono">
            {registryLabel(row.original.login.registry)}
          </span>
        ),
        meta: dataTableColumnMeta({ width: "minmax(0,1fr)" }),
      }),
      columnHelper.accessor(({ relays }) => relays, {
        id: "relays",
        header: "Relays",
        sortFn: "text",
        cell: ({ row }) => (
          <span className="truncate text-xs">{row.original.relays}</span>
        ),
        meta: dataTableColumnMeta({ hideBelow: "md", width: "minmax(0,1fr)" }),
      }),
      columnHelper.accessor(({ login }) => login.appCount, {
        id: "usage",
        header: "Used by",
        sortFn: (left, right) =>
          left.original.login.appCount - right.original.login.appCount,
        cell: ({ row }) => {
          const { appCount } = row.original.login
          return (
            <span className="type-meta">
              {appCount === 1 ? "1 App" : `${appCount} Apps`}
            </span>
          )
        },
        meta: dataTableColumnMeta({ hideBelow: "sm", width: "6.5rem" }),
      }),
      columnHelper.display({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <LoginActions login={row.original.login} onDialog={onDialog} />
        ),
        meta: dataTableColumnMeta(
          { width: "5rem" },
          { cellClassName: "px-1 sm:px-2", headerClassName: "px-1 sm:px-2" }
        ),
      }),
    ]),
    getRowId: ({ login }) => login.id,
    search: { fields: searchFields },
  })

export const RegistriesPage = React.memo(function RegistriesPage({
  searchStore,
}: {
  searchStore: DataTableSearchStore
}) {
  const { data: logins } = useSuspenseQuery({
    ...registryLoginsQueryOptions(),
    notifyOnChangeProps: ["data"],
  })
  const { data: relays } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectBackupRelays,
  })
  const [dialog, setDialog] = React.useState<OpenDialog | null>(null)
  const close = React.useCallback(() => setDialog(null), [])
  const add = React.useCallback(() => setDialog({ kind: "add" }), [])
  const definition = React.useMemo(() => tableDefinition(setDialog), [])
  const source = React.useMemo<DataTableSource<LoginRow>>(() => {
    const names = new Map(relays.map((r) => [r.relayId, r.relayName]))
    return {
      body: { kind: "ready" },
      refreshing: false,
      rows: logins.map((login) => ({
        login,
        relays: login.allRelays
          ? "Every Relay"
          : login.relayIds.map((id) => names.get(id) ?? id).join(", ") ||
            "No Relays",
      })),
    }
  }, [logins, relays])
  const emptyState = React.useCallback(
    ({ searchActive }: { searchActive: boolean }) => (
      <DataTableEmptyState
        action={
          searchActive ? undefined : (
            <Button size="sm" type="button" onClick={add}>
              <Plus /> Add login
            </Button>
          )
        }
        description={
          <span className="block max-w-sm">
            {searchActive
              ? "Try a registry, username, or Relay name."
              : "Save a login for a private registry, such as ghcr.io, then pick it for the Apps that pull from there."}
          </span>
        }
        icon={
          <Container className="size-6 text-muted-foreground/45 light:text-muted-foreground/72" />
        }
        title={
          searchActive
            ? "No registry logins match your search"
            : "No registry logins yet"
        }
      />
    ),
    [add]
  )
  return (
    <WorkspacePage>
      <DataTableWorkspace
        toolbar={<RegistriesToolbar searchStore={searchStore} onAdd={add} />}
      >
        <DataTable
          definition={definition}
          emptyState={emptyState}
          searchStore={searchStore}
          source={source}
        />
      </DataTableWorkspace>
      <React.Suspense fallback={null}>
        {dialog?.kind === "add" ? (
          <RegistryLoginDialog onClose={close} />
        ) : dialog?.kind === "edit" ? (
          <RegistryLoginDialog login={dialog.login} onClose={close} />
        ) : dialog?.kind === "delete" ? (
          <DeleteRegistryLoginDialog login={dialog.login} onClose={close} />
        ) : null}
      </React.Suspense>
    </WorkspacePage>
  )
})

const RegistriesToolbar = React.memo(function RegistriesToolbar({
  searchStore,
  onAdd,
}: {
  searchStore: DataTableSearchStore
  onAdd: () => void
}) {
  const queryClient = useQueryClient()
  const refresh = React.useCallback(
    () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.registryLogins.all }),
    [queryClient]
  )
  return (
    <DataTableToolbar
      actions={
        <Button aria-label="Add login" type="button" onClick={onAdd}>
          <Plus />
          <span className="hidden sm:inline">Add login</span>
        </Button>
      }
      leading={
        <InfraSyncButton label="Refresh registry logins" sync={refresh} />
      }
      search={{
        ariaLabel: "Search registry logins",
        closeMobileWhenEmpty: true,
        id: "registry-login-search",
        onValueChange: replaceDataTableUrlSearch,
        placeholder: "Search registry logins",
        store: searchStore,
      }}
    />
  )
})

const LoginActions = React.memo(function LoginActions({
  login,
  onDialog,
}: {
  login: RegistryLoginView
  onDialog: (dialog: OpenDialog) => void
}) {
  // Whoever added it, or an administrator, changes it.
  if (!login.canManage) return null
  return (
    <DataTableActionGroup>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={`Edit ${login.name}`}
            className="text-muted-foreground hover:text-primary-ink"
            size="icon-sm"
            type="button"
            variant="ghost"
            onClick={() => onDialog({ kind: "edit", login })}
          >
            <Pencil />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Edit</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={`Delete ${login.name}`}
            className="text-destructive hover:bg-destructive/10 hover:text-destructive light:hover:bg-destructive/20"
            size="icon-sm"
            type="button"
            variant="ghost"
            onClick={() => onDialog({ kind: "delete", login })}
          >
            <Trash2 />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Delete</TooltipContent>
      </Tooltip>
    </DataTableActionGroup>
  )
})

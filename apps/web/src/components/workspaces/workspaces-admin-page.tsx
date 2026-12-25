import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Building2, KeyRound, Layers, Plus } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import { DataTableEmptyState, DataTableTextCell } from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { WorkspaceIdentityCard } from "@/components/workspaces/workspace-identity-card"
import {
  WorkspaceStatusBadge,
  allowanceName,
  usageLabel,
} from "@/components/workspaces/workspace-parts"
import { WorkspaceInvitations } from "@/components/workspaces/workspaces-page"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import { createDataTableSearchStore } from "@/lib/data-table-search"
import { useLiveDataTableSource } from "@/lib/data-table-source"
import { formatBytes } from "@/lib/format-bytes"
import { workspaceDirectoryQueryOptions } from "@/lib/query-options"
import type { WorkspaceView } from "@/lib/workspaces"

// Loaded as they're opened, so the page doesn't carry them.
const loadDialogs = () =>
  import("@/components/workspaces/workspace-admin-dialogs")
const CreateWorkspaceDialog = React.lazy(async () => ({
  default: (await loadDialogs()).CreateWorkspaceDialog,
}))
const PlansDialog = React.lazy(async () => ({
  default: (await loadDialogs()).PlansDialog,
}))
const TokensDialog = React.lazy(async () => ({
  default: (await loadDialogs()).TokensDialog,
}))

type OpenDialog = "create" | "plans" | "tokens"

const ownersOf = ({ members }: WorkspaceView) =>
  members
    .filter(({ role, state }) => role === "owner" && state === "active")
    .map(({ name }) => name)
    .join(", ") || "Nobody"

const plansOf = ({ allowances, own }: WorkspaceView) =>
  own?.role ? "No limits" : allowances.map(allowanceName).join(", ") || "None"

const helper = createDataTableColumnHelper<WorkspaceView>()

/** Every workspace on this Kiln, with the plans and tokens behind them. */
export function WorkspacesAdminPage() {
  const [dialog, setDialog] = React.useState<OpenDialog | null>(null)
  const close = React.useCallback(() => setDialog(null), [])
  const [searchStore] = React.useState(createDataTableSearchStore)
  const { data, isPending, error, refetch, isRefetching } = useQuery(
    workspaceDirectoryQueryOptions()
  )
  const source = useLiveDataTableSource({
    data: data?.workspaces,
    error,
    isError: !!error,
    isLoading: isPending,
    refreshing: isRefetching,
    retry: refetch,
  })
  const definition = React.useMemo(
    () =>
      defineDataTable<WorkspaceView>({
        ariaLabel: "Workspaces",
        columns: helper.columns([
          helper.accessor("name", {
            header: "Workspace",
            sortFn: "text",
            cell: ({ row: { original: workspace } }) => (
              <WorkspaceIdentityCard
                // Its button covers the whole row.
                className="static w-full"
                workspace={workspace}
              />
            ),
            meta: dataTableColumnMeta({ width: "minmax(9.5rem,2fr)" }),
          }),
          helper.accessor(ownersOf, {
            id: "owner",
            header: "Owner",
            sortFn: "text",
            cell: ({ getValue }) => <DataTableTextCell value={getValue()} />,
            meta: dataTableColumnMeta({
              hideBelow: "xl",
              width: "minmax(0,1fr)",
            }),
          }),
          helper.accessor(plansOf, {
            id: "plan",
            header: "Plan",
            sortFn: "text",
            cell: ({ getValue }) => <DataTableTextCell value={getValue()} />,
            meta: dataTableColumnMeta({
              hideBelow: "md",
              width: "minmax(0,1fr)",
            }),
          }),
          helper.accessor(({ usage }) => usage.relays, {
            id: "relays",
            header: "Relays",
            cell: ({ row: { original } }) => (
              <DataTableTextCell
                value={usageLabel(
                  original.usage.relays,
                  original.limits.relays
                )}
              />
            ),
            meta: dataTableColumnMeta({
              width: { base: "5.5rem", lg: "6rem" },
            }),
          }),
          helper.accessor(({ usage }) => usage.backupStorageBytes, {
            id: "storage",
            header: "Backups",
            cell: ({ row: { original } }) => (
              <DataTableTextCell
                value={usageLabel(
                  original.usage.backupStorageBytes,
                  original.limits.backupStorageBytes,
                  formatBytes
                )}
              />
            ),
            meta: dataTableColumnMeta({ hideBelow: "lg", width: "8rem" }),
          }),
          helper.accessor(({ members }) => members.length, {
            id: "people",
            header: "People",
            cell: ({ getValue }) => (
              <DataTableTextCell value={String(getValue())} />
            ),
            meta: dataTableColumnMeta({ hideBelow: "xl", width: "6rem" }),
          }),
          helper.accessor("status", {
            header: "Status",
            sortFn: "text",
            cell: ({ getValue }) =>
              getValue() === "active" ? (
                <DataTableTextCell value="Active" />
              ) : (
                <WorkspaceStatusBadge status={getValue()} />
              ),
            meta: dataTableColumnMeta({ hideBelow: "sm", width: "7.5rem" }),
          }),
        ]),
        getRowId: ({ id }) => id,
        getRowClassName: () => "relative cursor-pointer",
        search: {
          fields: [
            ({ name }) => name,
            ({ id }) => id,
            plansOf,
            ({ members }) =>
              members.map(({ email, name }) => `${name} ${email}`).join(" "),
          ],
        },
        virtualization: true,
      }),
    []
  )
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-3 px-3 pt-3 pb-3 sm:px-5 sm:pb-5">
      <WorkspaceInvitations />
      <DataTableWorkspace
        toolbar={
          <DataTableToolbar
            search={{
              ariaLabel: "Search workspaces",
              placeholder: "Search workspaces or people",
              store: searchStore,
            }}
            actions={
              <>
                <Button
                  aria-label="Provisioning tokens"
                  disabled={!data}
                  variant="outline"
                  onClick={() => setDialog("tokens")}
                >
                  <KeyRound />
                  <span className="hidden lg:inline">Tokens</span>
                </Button>
                <Button
                  aria-label="Plans"
                  disabled={!data}
                  variant="outline"
                  onClick={() => setDialog("plans")}
                >
                  <Layers />
                  <span className="hidden lg:inline">Plans</span>
                </Button>
                <Button
                  aria-label="New workspace"
                  disabled={!data}
                  onClick={() => setDialog("create")}
                >
                  <Plus />
                  <span className="hidden sm:inline">New workspace</span>
                </Button>
              </>
            }
          />
        }
      >
        <DataTable
          definition={definition}
          emptyState={
            <DataTableEmptyState
              description="Try a workspace, a plan or someone's name."
              icon={<Building2 className="size-6 text-muted-foreground/45" />}
              title="No workspaces match your search"
            />
          }
          searchStore={searchStore}
          source={source}
        />
        {data ? (
          <React.Suspense fallback={null}>
            {dialog === "create" ? (
              <CreateWorkspaceDialog plans={data.plans} onClose={close} />
            ) : dialog === "plans" ? (
              <PlansDialog plans={data.plans} onClose={close} />
            ) : dialog === "tokens" ? (
              <TokensDialog tokens={data.tokens} onClose={close} />
            ) : null}
          </React.Suspense>
        ) : null}
      </DataTableWorkspace>
    </div>
  )
}

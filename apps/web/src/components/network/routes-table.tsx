import * as React from "react"
import { LoaderCircle, Pencil, Plus, Route, Trash2, Unplug } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import { CloudflareProxyStatus } from "@/components/cloudflare-proxy-status"
import {
  DataTableActionGroup,
  DataTableEmptyState,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import { HeldMark } from "@/components/held-mark"
import type { IdentityStatusPresentation } from "@/components/identity-name"
import { InfoCopyValue } from "@/components/info-page"
import {
  DomainKindIcon,
  PortKindIcon,
  TunnelKindIcon,
} from "@/components/instance-kind-icon"
import { PrimaryStar } from "@/components/primary-star"
import { StatusIndicator } from "@/components/status-indicator"
import { WorkspaceCopyValueButton } from "@/components/workspace-header"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import type { DataTableSearchStore } from "@/lib/data-table-search"
import type { DataTableSource } from "@/lib/data-table-source"

/** What a route is: a port, a domain, or a name in a tunnel. */
type RouteRowKind = "domain" | "port" | "tunnel"

/**
 * One way an instance is reached, as the Routes table lists it. Each kind of
 * instance makes these from what it has; the table knows nothing else.
 */
export interface RouteRow {
  id: string
  kind: RouteRowKind
  /** What someone types to reach it, which its copy button copies. */
  address: string
  /** What it's called, or what marks it out: "Voice chat", "alias". */
  label: string
  /** A mark beside its address, with what it means, such as "SRV". */
  badge?: { detail: string; label: string }
  /** How it's reached: its protocol, or the tunnel it's a name in. */
  type: string
  /** Where it goes: a port, a service's port, or another address. */
  destination: string
  /** The port or URL its copy button copies; `null` where there's neither. */
  destinationCopy: string | null
  /** Whether it's the primary address; `null` where it can't be. */
  primary: boolean | null
  /** Whether the person may make it the primary address. */
  canMakePrimary?: boolean
  /**
   * Whether its record goes through Cloudflare's proxy; `null` where
   * Cloudflare doesn't hold one.
   */
  proxied: boolean | null
  status: IdentityStatusPresentation | null
  /** Whether pressing its status checks again. */
  checks: boolean
  /** While a change to it saves. */
  busy: boolean
  edit: boolean
  /** How it's removed; `null` where it can't be, with why if there's a reason. */
  remove: { disconnects: boolean; label: string } | null
  removeBlocked: string | null
  /** What holds it as it is, by name, such as the Kiln file an App follows. */
  held?: string
  /** A route the Kiln file its App follows set. */
  kilnFile?: true
}

/**
 * The table's rows with how reading them stands: loading while there are
 * none yet, and a way to try again when a read failed. Rows that did load
 * stay, marked as possibly out of date.
 */
export function routesSource(
  rows: Array<RouteRow>,
  {
    error,
    loading,
    retry,
  }: { error: Error | null; loading: boolean; retry: () => void }
): DataTableSource<RouteRow> {
  return {
    body:
      rows.length > 0
        ? { kind: "ready" }
        : loading
          ? { kind: "loading" }
          : error
            ? { error, kind: "error", retry }
            : { kind: "ready" },
    notice: error && rows.length > 0 ? { kind: "stale", retry } : undefined,
    refreshing: false,
    rows,
  }
}

const columnHelper = createDataTableColumnHelper<RouteRow>()
const searchFields = [
  (row: RouteRow) => row.address,
  (row: RouteRow) => row.label,
  (row: RouteRow) => row.type,
  (row: RouteRow) => row.destination,
  (row: RouteRow) => row.status?.label,
] as const

export const RoutesTable = React.memo(function RoutesTable({
  canAdd,
  searchStore,
  showPrimary,
  source,
  onAdd,
  onCheck,
  onEdit,
  onMakePrimary,
  onRemove,
}: {
  canAdd: boolean
  searchStore: DataTableSearchStore
  /** Whether its kind of instance has a primary address at all. */
  showPrimary: boolean
  source: DataTableSource<RouteRow>
  onAdd: () => void
  onCheck: (id: string) => void
  onEdit: (id: string) => void
  onMakePrimary: (id: string) => void
  onRemove: (id: string) => void
}) {
  const definition = React.useMemo(
    () =>
      defineDataTable({
        ariaLabel: "Routes",
        columns: columnHelper.columns([
          columnHelper.display({
            id: "kind",
            header: () => <span className="sr-only">Kind</span>,
            enableSorting: false,
            cell: ({ row }) => <KindIcon kind={row.original.kind} />,
            meta: dataTableColumnMeta(
              { width: "2.75rem" },
              {
                cellClassName: "justify-center px-0",
                headerClassName: "justify-center px-0",
              }
            ),
          }),
          ...(showPrimary
            ? [
                columnHelper.display({
                  id: "primary",
                  header: () => <span className="sr-only">Primary</span>,
                  enableSorting: false,
                  cell: ({ row }) =>
                    row.original.primary === null ? null : (
                      <PrimaryStar
                        disabled={
                          row.original.busy || !row.original.canMakePrimary
                        }
                        name={row.original.address}
                        noun="address"
                        primary={row.original.primary}
                        onMakePrimary={() => onMakePrimary(row.original.id)}
                      />
                    ),
                  meta: dataTableColumnMeta(
                    { width: "2rem" },
                    {
                      cellClassName: "justify-center px-0",
                      headerClassName: "px-0",
                    }
                  ),
                }),
              ]
            : []),
          columnHelper.accessor((row) => row.address, {
            id: "address",
            header: "Address",
            sortFn: "text",
            cell: ({ row }) => <AddressCell row={row.original} />,
            meta: dataTableColumnMeta(
              { width: { base: "minmax(0,1fr)", sm: "minmax(0,2fr)" } },
              { cellClassName: "px-2", headerClassName: "pl-2" }
            ),
          }),
          columnHelper.accessor((row) => row.type, {
            id: "type",
            header: "Type",
            sortFn: "text",
            cell: ({ row }) => (
              <span className="truncate text-[0.8125rem]">
                {row.original.type}
              </span>
            ),
            meta: dataTableColumnMeta({
              hideBelow: "md",
              width: "minmax(5rem,0.6fr)",
            }),
          }),
          columnHelper.accessor((row) => row.destination, {
            id: "destination",
            header: "Destination",
            sortFn: "text",
            cell: ({ row }) =>
              row.original.destinationCopy ? (
                <InfoCopyValue
                  className="text-foreground"
                  display={row.original.destination}
                  label="destination"
                  value={row.original.destinationCopy}
                />
              ) : (
                <span className="type-code truncate text-foreground">
                  {row.original.destination}
                </span>
              ),
            meta: dataTableColumnMeta({
              hideBelow: "sm",
              // Room for a port and its copy button.
              width: "minmax(8.75rem,1fr)",
            }),
          }),
          columnHelper.display({
            id: "proxy",
            header: "Proxy",
            enableSorting: false,
            cell: ({ row }) =>
              row.original.proxied === null ? null : (
                <CloudflareProxyStatus
                  iconOnly
                  proxied={row.original.proxied}
                />
              ),
            meta: dataTableColumnMeta({ hideBelow: "md", width: "3.75rem" }),
          }),
          columnHelper.accessor((row) => row.status?.label ?? "", {
            id: "status",
            header: () => (
              <span className="sr-only sm:not-sr-only">Status</span>
            ),
            sortFn: "text",
            cell: ({ row }) =>
              row.original.status ? (
                <StatusIndicator
                  status={row.original.status}
                  onActivate={
                    row.original.checks
                      ? () => onCheck(row.original.id)
                      : undefined
                  }
                />
              ) : null,
            meta: dataTableColumnMeta(
              { width: { base: "2rem", sm: "7.75rem" } },
              { headerLabelClassName: "shrink-0 overflow-visible text-clip" }
            ),
          }),
          columnHelper.display({
            id: "actions",
            header: () => <span className="sr-only">Actions</span>,
            enableSorting: false,
            cell: ({ row }) => (
              <RouteActions
                row={row.original}
                onEdit={onEdit}
                onRemove={onRemove}
              />
            ),
            meta: dataTableColumnMeta(
              { width: "5.5rem" },
              { cellClassName: "px-2", headerClassName: "px-2" }
            ),
          }),
        ]),
        // The primary address stands out.
        getRowClassName: (row) =>
          row.original.primary ? "bg-primary/[0.06]" : "",
        getRowId: (row) => row.id,
        search: { fields: searchFields },
      }),
    [onCheck, onEdit, onMakePrimary, onRemove, showPrimary]
  )
  // The primary address leads, until a column is sorted by.
  const ordered = React.useMemo(
    () => ({
      ...source,
      rows: [
        ...source.rows.filter((row) => row.primary === true),
        ...source.rows.filter((row) => row.primary !== true),
      ],
    }),
    [source]
  )
  return (
    <DataTable
      definition={definition}
      emptyState={({ searchActive }) => (
        <DataTableEmptyState
          action={
            searchActive || !canAdd ? null : (
              <Button size="sm" type="button" onClick={onAdd}>
                <Plus /> Add route
              </Button>
            )
          }
          description={null}
          icon={<Route className="size-6 text-muted-foreground/45" />}
          title={searchActive ? "No routes match your search" : "No routes"}
        />
      )}
      searchStore={searchStore}
      source={ordered}
    />
  )
})

const kinds: Record<
  RouteRowKind,
  { Icon: React.ComponentType<{ className?: string }>; label: string }
> = {
  domain: { Icon: DomainKindIcon, label: "Domain" },
  port: { Icon: PortKindIcon, label: "Port" },
  tunnel: { Icon: TunnelKindIcon, label: "Tunnel" },
}

function KindIcon({ kind }: { kind: RouteRowKind }) {
  const { Icon, label } = kinds[kind]
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={label}
          className="grid size-7 place-items-center"
          role="img"
        >
          <Icon className="size-4" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

const AddressCell = React.memo(function AddressCell({
  row,
}: {
  row: RouteRow
}) {
  const marked =
    row.primary === true || row.badge !== undefined || row.held !== undefined
  return (
    <span className="grid min-w-0 gap-0.5 text-[0.8125rem]">
      {/* The address as the page's header shows one: all of it copies. */}
      <WorkspaceCopyValueButton label="address" value={row.address} />
      {/* What marks it out and what it's called go beneath, so the address
          keeps the row's width. */}
      {marked || row.label ? (
        <span className="flex min-w-0 items-center gap-1.5">
          {row.primary ? <Mark tone="primary">Primary</Mark> : null}
          {row.badge ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex shrink-0" tabIndex={0}>
                  <Mark tone="neutral">{row.badge.label}</Mark>
                </span>
              </TooltipTrigger>
              <TooltipContent>{row.badge.detail}</TooltipContent>
            </Tooltip>
          ) : null}
          {row.held ? <HeldMark by={row.held} /> : null}
          {row.label ? (
            <span className="type-meta truncate text-muted-foreground">
              {row.label}
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  )
})

/** A word beside an address that says what marks it out. */
function Mark({
  children,
  tone,
}: {
  children: React.ReactNode
  tone: "neutral" | "primary"
}) {
  return (
    <span
      className={cn(
        "type-meta shrink-0 rounded-sm border px-1.5 leading-4",
        tone === "primary"
          ? "border-primary/40 bg-primary/10 text-primary-ink"
          : "border-border text-muted-foreground"
      )}
    >
      {children}
    </span>
  )
}

const RouteActions = React.memo(function RouteActions({
  row,
  onEdit,
  onRemove,
}: {
  row: RouteRow
  onEdit: (id: string) => void
  onRemove: (id: string) => void
}) {
  if (row.busy) {
    return (
      <DataTableActionGroup>
        <span
          aria-label="Saving"
          className="grid size-8 place-items-center text-muted-foreground"
          role="status"
        >
          <LoaderCircle className="size-3.5 animate-spin" />
        </span>
      </DataTableActionGroup>
    )
  }
  if (!row.edit && !row.remove && !row.removeBlocked) return null
  return (
    <DataTableActionGroup>
      {row.edit ? (
        <IconAction
          label={`Edit ${row.address}`}
          tooltip="Edit"
          onClick={() => onEdit(row.id)}
        >
          <Pencil />
        </IconAction>
      ) : null}
      {row.remove || row.removeBlocked ? (
        <IconAction
          destructive
          disabled={!row.remove}
          label={row.remove?.label ?? `Remove ${row.address}`}
          tooltip={row.removeBlocked ?? row.remove?.label ?? "Remove"}
          onClick={() => onRemove(row.id)}
        >
          {row.remove?.disconnects ? <Unplug /> : <Trash2 />}
        </IconAction>
      ) : null}
    </DataTableActionGroup>
  )
})

function IconAction({
  children,
  destructive = false,
  disabled = false,
  label,
  tooltip,
  onClick,
}: {
  children: React.ReactNode
  destructive?: boolean
  disabled?: boolean
  label: string
  tooltip: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A disabled button shows no tooltip, so the span takes the hover. */}
        <span className="inline-flex">
          <Button
            aria-label={label}
            className={cn(
              destructive &&
                "text-destructive hover:bg-destructive/10 hover:text-destructive light:hover:bg-destructive/20"
            )}
            disabled={disabled}
            size="icon-sm"
            type="button"
            variant="ghost"
            onClick={onClick}
          >
            {children}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}

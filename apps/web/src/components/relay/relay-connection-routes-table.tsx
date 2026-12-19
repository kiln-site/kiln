import * as React from "react"
import {
  ArrowLeft,
  ArrowRight,
  CircleAlert,
  GripVertical,
  Trash2,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { Switch } from "@workspace/ui/components/switch"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"
import { CloudflareLogo } from "@/components/brand-logos"
import {
  DataTableActionGroup,
  DataTableIconAction,
} from "@/components/data-table"
import { DataTable } from "@/components/data-table-view"
import { StatusIndicator } from "@/components/status-indicator"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import { useLiveDataTableSource } from "@/lib/data-table-source"
import { direction, type ControlRoute } from "@/lib/relay-routes"

export function RouteIssue({
  issue,
  detail,
}: {
  issue: string
  detail: string
}) {
  const [open, setOpen] = React.useState(false)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={issue + " — " + detail}
          className="type-meta relative inline-flex h-6 w-fit max-w-full cursor-help items-center gap-1.5 whitespace-nowrap text-destructive outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.preventDefault()
            setOpen(!open)
          }}
        >
          <CircleAlert className="size-4 shrink-0" />
          <span className="hidden truncate sm:inline">{issue}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent
        sideOffset={6}
        className="max-w-[min(19rem,85vw)] flex-col items-start gap-1 p-3 text-left"
      >
        <strong>{issue}</strong>
        <span className="leading-relaxed">{detail}</span>
      </TooltipContent>
    </Tooltip>
  )
}

export interface ConnectionRouteRow {
  route: ControlRoute
  address: string | null
  endpoint: string
  network: string | null
  cloud: string | null | undefined
  status: string
  detail: string | null
  latency: string | null
  live: boolean
  blocked: boolean
  last: boolean
}

const column = createDataTableColumnHelper<ConnectionRouteRow>()

function Direction({ route }: { route: ControlRoute }) {
  const outgoing = direction(route) === "relay"
  const Arrow = outgoing ? ArrowLeft : ArrowRight
  return (
    <span className="type-label inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
      <Arrow className="size-3.5" />
      {outgoing ? "Dial out" : "Dial in"}
    </span>
  )
}

function RouteStatus({ row }: { row: ConnectionRouteRow }) {
  if (row.detail) return <RouteIssue issue={row.status} detail={row.detail} />
  return (
    <StatusIndicator
      status={{
        label: row.status,
        detail: row.status,
        tone: row.live ? "success" : "neutral",
      }}
    />
  )
}

function RouteEndpoint({ row }: { row: ConnectionRouteRow }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="type-code truncate">{row.endpoint}</span>
      <div className="type-meta flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <span className="lg:hidden">
          <Direction route={row.route} />
        </span>
        {row.cloud ? (
          <span className="inline-flex min-w-0 items-center gap-1">
            <CloudflareLogo className="size-4 shrink-0" />
            <span className="truncate">Cloudflare · {row.cloud}</span>
          </span>
        ) : (
          <span className="truncate">
            {row.network ?? (row.route.id === "relay" ? "Hearth" : "Relay")}
          </span>
        )}
      </div>
    </div>
  )
}

function removalBlocked(row: ConnectionRouteRow, canEdit: boolean) {
  if (!("hostname" in row.route)) return "Built-in routes can’t be removed"
  if (!canEdit) return "You can’t remove routes"
  if (row.last) return "Keep one allowed route enabled"
  return null
}

function RouteActions({
  row,
  index,
  canEdit,
  editable,
  change,
}: {
  row: ConnectionRouteRow
  index: number
  canEdit: boolean
  editable: boolean
  change: (replacement: ControlRoute | null) => void
}) {
  const { route, blocked, last } = row
  const keep = removalBlocked(row, canEdit)
  return (
    <DataTableActionGroup>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Switch
              aria-label={"Enable route " + (index + 1)}
              checked={route.enabled && !blocked}
              disabled={!editable || blocked || last}
              onCheckedChange={(enabled) => change({ ...route, enabled })}
            />
          </span>
        </TooltipTrigger>
        <TooltipContent>
          {blocked
            ? "Blocked by the direction policy"
            : last
              ? "Keep one allowed route enabled"
              : route.enabled
                ? "Disable route"
                : "Enable route"}
        </TooltipContent>
      </Tooltip>
      <DataTableIconAction
        destructive
        disabled={!editable || !!keep}
        label={"Remove route " + (index + 1)}
        tooltip={keep ?? "Remove route"}
        onClick={() => change(null)}
      >
        <Trash2 />
      </DataTableIconAction>
    </DataTableActionGroup>
  )
}

// The priority order is the rendered order. Sorting and filtering would
// make a drop position ambiguous.
function indexAt(target: EventTarget | null) {
  return target instanceof Element
    ? target.closest<HTMLTableRowElement>("tbody tr")?.sectionRowIndex
    : undefined
}

export function ConnectionRoutesTable({
  rows,
  canEdit,
  editable,
  focus,
  selected,
  setHover,
  update,
  error,
  retry,
}: {
  rows: ConnectionRouteRow[]
  canEdit: boolean
  editable: boolean
  focus: string | null
  selected: string | null
  setHover: (id: string | null) => void
  update: (routes: ControlRoute[]) => void
  error: Error | null
  retry: () => void
}) {
  const table = React.useRef<HTMLDivElement>(null)
  const [dragging, drag] = React.useState<number | null>(null)
  const [over, setOver] = React.useState<number | null>(null)
  const source = useLiveDataTableSource({
    data: rows,
    error,
    isError: !!error,
    isLoading: false,
    retry,
  })
  const selectedIndex = rows.findIndex((row) => row.route.id === selected)
  React.useLayoutEffect(() => {
    if (selectedIndex >= 0)
      table.current
        ?.querySelector("tbody")
        ?.rows[selectedIndex]?.scrollIntoView({ block: "nearest" })
  }, [selectedIndex])

  const move = React.useCallback(
    (from: number, to: number) => {
      if (!editable || !rows[from] || !rows[to] || from === to) return
      const copy = rows.map((row) => row.route)
      copy.splice(to, 0, ...copy.splice(from, 1))
      update(copy)
    },
    [editable, rows, update]
  )

  const columns = React.useMemo(
    () =>
      column.columns([
        column.display({
          id: "priority",
          header: () => (
            <span className="w-full text-center">
              <span className="sm:hidden">#</span>
              <span className="hidden sm:inline">Order</span>
            </span>
          ),
          enableSorting: false,
          cell: ({ row }) => (
            <>
              {canEdit && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={!editable}
                  aria-label={
                    "Move route " +
                    (row.index + 1) +
                    ". Drag or use arrow keys."
                  }
                  className="cursor-grab touch-none text-muted-foreground active:cursor-grabbing"
                  draggable={editable}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move"
                    event.dataTransfer.setData("text/plain", row.id)
                    drag(row.index)
                  }}
                  onPointerDown={(event) => {
                    if (event.pointerType !== "touch") return
                    event.currentTarget.setPointerCapture(event.pointerId)
                    drag(row.index)
                  }}
                  onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId))
                      return
                    setOver(
                      indexAt(
                        document.elementFromPoint(event.clientX, event.clientY)
                      ) ?? null
                    )
                  }}
                  onPointerUp={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId))
                      return
                    const target = indexAt(
                      document.elementFromPoint(event.clientX, event.clientY)
                    )
                    if (target !== undefined) move(row.index, target)
                  }}
                  onLostPointerCapture={() => {
                    setOver(null)
                    drag(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                      return
                    event.preventDefault()
                    move(
                      row.index,
                      row.index + (event.key === "ArrowUp" ? -1 : 1)
                    )
                  }}
                >
                  <GripVertical />
                </Button>
              )}
              <span className="type-code text-muted-foreground">
                {row.index + 1}
              </span>
            </>
          ),
          meta: dataTableColumnMeta(
            { width: { base: "3rem", sm: "4.5rem" } },
            {
              cellClassName: "justify-center px-0 sm:gap-1",
              headerClassName: "px-0",
            }
          ),
        }),
        column.display({
          id: "endpoint",
          header: "Endpoint",
          enableSorting: false,
          cell: ({ row }) => <RouteEndpoint row={row.original} />,
          meta: dataTableColumnMeta(
            { width: "minmax(0,1fr)" },
            { cellClassName: "px-1 sm:px-3", headerClassName: "px-1 sm:px-3" }
          ),
        }),
        column.display({
          id: "direction",
          header: "Direction",
          enableSorting: false,
          cell: ({ row }) => <Direction route={row.original.route} />,
          meta: dataTableColumnMeta({ width: "7rem", hideBelow: "lg" }),
        }),
        column.display({
          id: "status",
          header: () => <span className="sr-only sm:not-sr-only">Status</span>,
          enableSorting: false,
          cell: ({ row }) => <RouteStatus row={row.original} />,
          meta: dataTableColumnMeta(
            { width: { base: "2rem", sm: "9rem" } },
            {
              cellClassName: "px-1 sm:px-3 justify-center sm:justify-start",
              headerClassName: "px-1 sm:px-3",
            }
          ),
        }),
        column.display({
          id: "latency",
          header: "Latency",
          enableSorting: false,
          cell: ({ row }) => (
            <span className="type-code text-muted-foreground">
              {row.original.latency ?? "—"}
            </span>
          ),
          meta: dataTableColumnMeta({ width: "6rem", hideBelow: "lg" }),
        }),
        column.display({
          id: "actions",
          header: () => <span className="sr-only sm:not-sr-only">Enabled</span>,
          enableSorting: false,
          cell: ({ row }) => (
            <RouteActions
              row={row.original}
              index={row.index}
              canEdit={canEdit}
              editable={editable}
              change={(replacement) => {
                const copy = rows.map((item) => item.route)
                if (replacement) copy[row.index] = replacement
                else copy.splice(row.index, 1)
                update(copy)
              }}
            />
          ),
          meta: dataTableColumnMeta(
            { width: { base: "5.5rem", sm: "7rem" } },
            { cellClassName: "px-1 sm:px-3", headerClassName: "px-1 sm:px-3" }
          ),
        }),
      ]),
    [canEdit, editable, move, rows, update]
  )

  const definition = defineDataTable<ConnectionRouteRow>({
    ariaLabel: "Connection routes",
    columns,
    getRowId: (row) => row.route.id,
    getRowClassName: (row) =>
      cn(
        focus === row.id && "bg-muted/40",
        dragging === row.index && "opacity-50",
        over === row.index && "bg-primary/10"
      ),
  })
  function highlight(target: EventTarget) {
    const index = indexAt(target)
    setHover(index === undefined ? null : (rows[index]?.route.id ?? null))
  }
  return (
    <div
      ref={table}
      className="flex min-h-0 flex-1 flex-col"
      onMouseOver={(event) => highlight(event.target)}
      onFocus={(event) => highlight(event.target)}
      onBlur={() => setHover(null)}
      onMouseLeave={() => setHover(null)}
      onDragOver={(event) => {
        if (dragging === null) return
        event.preventDefault()
        setOver(indexAt(event.target) ?? null)
      }}
      onDrop={(event) => {
        if (dragging === null) return
        event.preventDefault()
        const index = indexAt(event.target)
        if (index !== undefined) move(dragging, index)
        drag(null)
        setOver(null)
      }}
      onDragEnd={() => {
        drag(null)
        setOver(null)
      }}
    >
      <DataTable definition={definition} source={source} emptyState={null} />
    </div>
  )
}

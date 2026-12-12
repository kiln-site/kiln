import * as React from "react"
import {
  useInfiniteQuery,
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query"
import { ArrowRight, History, RotateCcw, LoaderCircle } from "lucide-react"
import { RelativeTime } from "@/components/relative-time"
import { InstanceCard } from "@/components/instance-card"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { cn } from "@workspace/ui/lib/utils"
import { DataTable } from "@/components/data-table-view"
import {
  createDataTableColumnHelper,
  dataTableColumnMeta,
  defineDataTable,
} from "@/lib/data-table"
import { useCursorDataTableSource } from "@/lib/data-table-source"
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@workspace/ui/components/tooltip"
import { showToast } from "@workspace/ui/components/sonner"
import {
  fieldLabel,
  sectionLabel,
  type Change,
  type Section,
} from "@/lib/configuration-history"
import type { HistoryTarget } from "@/lib/configuration-revisions.server"
import {
  formatCpuLimit,
  formatMemoryLimit,
  formatDiskLimit,
} from "@/lib/resource-limits"
import { queryKeys } from "@/lib/query-options"
import {
  getConfigurationHistory,
  compareConfiguration,
  restoreConfiguration,
} from "@/server/configuration-history"

type Subject = HistoryTarget & { name: string }
type Revision = Awaited<
  ReturnType<typeof getConfigurationHistory>
>["revisions"][number]
function value(path: string, amount: Change["before"]) {
  if (typeof amount === "string") return amount
  if (path.endsWith("cpuMillis")) return formatCpuLimit(amount)
  return path === "diskBytes"
    ? formatDiskLimit(amount)
    : formatMemoryLimit(amount)
}

export function changeSummary(changes: Change[]) {
  return changes
    .map(
      (c) =>
        `${fieldLabel(c.path)} · ${value(c.path, c.before)} → ${value(c.path, c.after)}`
    )
    .join(", ")
}

const historyTitle = {
  name: "Display name history",
  limits: "Resource limit history",
}

// Activity shows a bounded time window. Keep the complete version stream
// available even when its latest event is outside that window.
export function HistoryMenu({ target }: { target: Subject }) {
  const [section, setSection] = React.useState<Section>()
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="icon-sm"
            type="button"
            aria-label="Configuration history"
          >
            <History />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setSection("name")}>
            {historyTitle.name}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setSection("limits")}>
            {historyTitle.limits}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {section ? (
        <HistoryDialog
          section={section}
          target={target}
          onClose={() => setSection(undefined)}
        />
      ) : null}
    </>
  )
}

const revisionKey = (row: Revision) => String(row.version)
const RollbackContext = React.createContext<
  ((revision: Revision) => void) | null
>(null)

export function HistoryDialog({
  target,
  section,
  event,
  onClose,
}: {
  target: Subject
  section: Section
  event?: Revision
  onClose: () => void
}) {
  const { id, kind, relayId } = target
  const data = { id, kind, relayId, section }
  const titleRef = React.useRef<HTMLHeadingElement>(null)
  const [rollback, setRollback] = React.useState<Revision>()
  const [latest, setLatest] = React.useState(false)
  const selected = latest ? undefined : event?.version
  const query = useInfiniteQuery({
    queryKey: ["configuration-history", data, selected],
    initialPageParam: undefined as number | undefined,
    queryFn: async ({ pageParam }) => {
      let page = await getConfigurationHistory({
        data: { ...data, before: pageParam },
      })
      // Deep links can be many pages back. Fetch that window directly and
      // offer a jump to the latest page instead of reordering the stream.
      const earlier =
        pageParam === undefined &&
        selected !== undefined &&
        page.more &&
        selected < (page.revisions.at(-1)?.version ?? 0)
      if (earlier) {
        page = await getConfigurationHistory({
          data: { ...data, before: selected + 1 },
        })
      }
      return {
        earlier,
        items: page.revisions,
        nextCursor: page.more ? (page.revisions.at(-1)?.version ?? null) : null,
        writable: page.writable,
      }
    },
    getNextPageParam: (page) => page.nextCursor,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const history = useCursorDataTableSource({
    getRowKey: revisionKey,
    query,
    resetKey: [id, relayId, section].join("/"),
  })
  // Even if an instance was removed, its audit event remains readable.
  const source = React.useMemo(() => {
    if (!event || history.body.kind !== "error") return history
    return {
      ...history,
      notice: { kind: "stale" as const, retry: history.body.retry },
      body: { kind: "ready" as const },
      rows: [event],
    }
  }, [event, history])
  const definition = React.useMemo(
    () =>
      defineDataTable<Revision>({
        ariaLabel: historyTitle[section],
        columns: revisionColumns,
        getRowId: revisionKey,
        getRowClassName: (row) =>
          row.original.version === selected
            ? "bg-primary/7 shadow-[inset_2px_0_var(--primary)] hover:bg-primary/10"
            : "",
        virtualization: selected ? { initialRowId: String(selected) } : true,
      }),
    [section, selected]
  )
  const writable = query.data?.pages[0]?.writable
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        // The virtualizer measures rows on mount. Zoom would scale that first measurement.
        disableOpenAnimation
        initialFocus={titleRef}
        className="flex h-[min(34rem,calc(100dvh-2rem))] min-w-0 flex-col gap-0 overflow-hidden bg-[color-mix(in_oklab,var(--surface-overlay)_97%,transparent)] p-0 sm:max-w-[min(48rem,calc(100%-2rem))] data-[nested-dialog-open]:[&>button.absolute]:invisible"
      >
        <DialogHeader className="shrink-0 gap-3 border-b px-4 py-4 pr-12 sm:pl-5">
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            {historyTitle[section]}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {target.name}
          </DialogDescription>
          <div className="flex items-center gap-2">
            <InstanceCard
              className="min-w-0 flex-1"
              instance={target}
              name={target.name}
              meta={target.id}
              metaClassName="font-mono"
              showFavorite={false}
              showStatus={false}
            />
            {query.data?.pages[0]?.earlier ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setLatest(true)}
              >
                Show latest
              </Button>
            ) : null}
          </div>
        </DialogHeader>
        <RollbackContext.Provider value={writable ? setRollback : null}>
          <DataTable
            definition={definition}
            source={source}
            emptyState={
              <Message>
                Changes to {sectionLabel[section].toLowerCase()} will appear
                here.
              </Message>
            }
          />
        </RollbackContext.Provider>
        {rollback ? (
          <RestoreDialog
            revision={rollback}
            target={data}
            onCancel={() => setRollback(undefined)}
            onClose={onClose}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

const column = createDataTableColumnHelper<Revision>()
const revisionColumns = column.columns([
  column.display({
    id: "version",
    header: () => (
      <>
        <span className="hidden sm:inline">Version</span>
        <span className="sm:hidden">Ver.</span>
      </>
    ),
    cell: ({ row }) => (
      <span className="type-meta truncate font-mono text-muted-foreground">
        v{row.original.version}
      </span>
    ),
    meta: dataTableColumnMeta(
      { width: { base: "3rem", sm: "5.75rem" } },
      { cellClassName: "pr-0 sm:pl-5", headerClassName: "pr-0 sm:pl-5" }
    ),
  }),
  column.display({
    id: "change",
    header: "Change",
    cell: ({ row }) => <RevisionChange revision={row.original} />,
    meta: dataTableColumnMeta(
      { width: "minmax(0,1fr)" },
      { cellClassName: "max-sm:px-1.5", headerClassName: "max-sm:px-1.5" }
    ),
  }),
  column.display({
    id: "actor",
    header: "Changed by",
    cell: ({ row }) => (
      <div className="min-w-0">
        <div className="truncate text-[0.8125rem] font-medium">
          {row.original.actor}
        </div>
        <div className="type-meta truncate text-muted-foreground">
          {row.original.source === "cli"
            ? "CLI · "
            : row.original.source === "observed"
              ? "Detected "
              : null}
          <RelativeTime timestamp={row.original.at} />
        </div>
      </div>
    ),
    meta: dataTableColumnMeta({ width: "10.5rem", hideBelow: "sm" }),
  }),
  column.display({
    id: "rollback",
    header: () => <span className="sr-only">Roll back</span>,
    cell: ({ row }) => <RollbackButton revision={row.original} />,
    meta: dataTableColumnMeta(
      { width: { base: "3rem", sm: "7.75rem" } },
      { cellClassName: "justify-end pl-0 pr-2 sm:pr-4" }
    ),
  }),
])

function RollbackButton({ revision }: { revision: Revision }) {
  const rollback = React.useContext(RollbackContext)
  if (!rollback) return null
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="max-sm:size-9 max-sm:p-0"
          aria-label={`Roll back change v${revision.version}`}
          onClick={() => rollback(revision)}
        >
          <RotateCcw />
          <span className="max-sm:hidden">Roll back</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        Undo the change made in v{revision.version}
      </TooltipContent>
    </Tooltip>
  )
}

// Keep the summary within two lines. All values, including long names and
// changes to several services, remain accessible on touch and keyboard.
function RevisionChange({ revision }: { revision: Revision }) {
  const { changes, actor, at, from } = revision
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-full w-full min-w-0 cursor-pointer flex-col justify-center gap-0.5 text-left text-[0.8125rem] outline-none hover:text-primary-ink focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
          aria-label={`View changes in v${revision.version}`}
        >
          {changes.slice(0, 2).map((change, i) => (
            <span
              key={change.path}
              className={cn(
                "flex w-full min-w-0 items-center gap-1.5 leading-5 tabular-nums",
                i === 1 && "max-sm:hidden"
              )}
            >
              {change.path !== "name" ? (
                <span className="max-w-[35%] truncate text-xs text-muted-foreground">
                  {fieldLabel(change.path)}
                </span>
              ) : null}
              <span className="truncate text-muted-foreground">
                {value(change.path, change.before)}
              </span>
              <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-medium">
                {value(change.path, change.after)}
              </span>
              {i === 0 && changes.length > 1 ? (
                <span className="type-meta shrink-0 text-muted-foreground sm:hidden">
                  +{changes.length - 1}
                </span>
              ) : null}
              {i === 1 && changes.length > 2 ? (
                <span className="type-meta shrink-0 text-muted-foreground">
                  +{changes.length - 2}
                </span>
              ) : null}
            </span>
          ))}
          {from !== null && changes.length === 1 ? (
            <span className="type-meta hidden truncate text-muted-foreground sm:block">
              Restored from {versionName(from)}
            </span>
          ) : null}
          <span className="type-meta w-full truncate text-muted-foreground sm:hidden">
            {actor} · <RelativeTime timestamp={at} />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[min(24rem,70dvh)] w-[min(25rem,calc(100vw-2rem))] space-y-2 overflow-y-auto"
      >
        <div className="type-support wrap-anywhere">
          {actor} · {new Date(at).toLocaleString()}
          {revision.source === "cli" ? " · CLI" : null}
        </div>
        {from !== null ? (
          <div className="type-meta text-muted-foreground">
            Restored from {versionName(from)}
          </div>
        ) : null}
        <ChangeList changes={changes} />
      </PopoverContent>
    </Popover>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <div className="type-support grid place-content-center p-6 text-center text-muted-foreground">
      {children}
    </div>
  )
}

function versionName(version: number) {
  return version === 0 ? "Original" : `v${version}`
}

function RestoreDialog({
  revision,
  target,
  onCancel,
  onClose,
}: {
  revision: Revision
  target: HistoryTarget & { section: Section }
  onCancel: () => void
  onClose: () => void
}) {
  const client = useQueryClient()
  const version = revision.version - 1
  const revert = revision.changes
  const [toggled, setToggled] = React.useState<string[]>([])
  const result = useQuery({
    queryKey: ["configuration-compare", target, version],
    queryFn: () => compareConfiguration({ data: { ...target, version } }),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const changes = (result.data?.changes ?? []).filter((c) =>
    revert.some((row) => row.path === c.path)
  )
  const conflicts = changes.filter((c) =>
    revert.some((row) => row.path === c.path && row.after !== c.before)
  )
  const paths = changes
    .filter((c) => toggled.includes(c.path) === conflicts.includes(c))
    .map((c) => c.path)
  const removesLimit = changes.some(
    (c) => paths.includes(c.path) && c.path !== "diskBytes" && c.after === null
  )
  const restore = useMutation({
    mutationFn: async () => {
      if (!result.data) throw new Error("Review this version again")
      await restoreConfiguration({
        data: { ...target, version, head: result.data.head, paths },
      })
    },
    onError: (error) => {
      // Never retry a refused patch from the same stale preview.
      void client.invalidateQueries({
        queryKey: ["configuration-history", target],
      })
      onCancel()
      showToast({ type: "error", message: error.message })
    },
    onSuccess: () => {
      const keys = [
        ["activity"],
        ["configuration-history", target],
        target.kind === "server"
          ? queryKeys.relay.server(target.id)
          : target.kind === "app"
            ? queryKeys.apps.all
            : target.kind === "database"
              ? queryKeys.databases.all
              : queryKeys.relays,
      ]
      for (const queryKey of keys) void client.invalidateQueries({ queryKey })
      showToast({ message: "Configuration restored", type: "success" })
      onClose()
    },
  })
  const title = React.useRef<HTMLHeadingElement>(null)
  const saving = restore.isPending
  const multiple = changes.length > 1
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onCancel()
      }}
    >
      <DialogContent
        initialFocus={title}
        showCloseButton={!saving}
        className="flex h-[min(20rem,calc(100dvh-2rem))] flex-col gap-4 overflow-hidden bg-[color-mix(in_oklab,var(--surface-overlay)_97%,transparent)]"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle ref={title} tabIndex={-1} className="outline-none">
            Roll back change
          </DialogTitle>
          <DialogDescription>
            Undo the change made in v{revision.version}. This creates a new
            version.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
          {result.isPending ? (
            <Message>Loading settings…</Message>
          ) : result.isError ? (
            <p role="alert">{result.error.message}</p>
          ) : changes.length ? (
            <>
              {conflicts.length ? (
                <p role="alert" className="type-support text-amber-500">
                  Edited again since this change. Review the current values for{" "}
                  {conflicts.map((c) => fieldLabel(c.path)).join(", ")} before
                  restoring.
                </p>
              ) : null}
              <ChangeList
                changes={changes}
                {...((multiple || conflicts.length > 0) && {
                  selection: {
                    paths,
                    toggle: (path: string) =>
                      setToggled((old) =>
                        old.includes(path)
                          ? old.filter((p) => p !== path)
                          : [...old, path]
                      ),
                    saving,
                  },
                })}
              />
              {target.section === "limits" ? (
                <p className="type-support text-muted-foreground">
                  {target.kind === "server"
                    ? "The server will use these limits on its next restart."
                    : target.kind === "app"
                      ? removesLimit
                        ? "Removing a CPU or memory limit takes effect on the next deployment."
                        : "The Relay will apply these limits to the running containers."
                      : removesLimit
                        ? "Removing a CPU or memory limit recreates the database container and can interrupt connections."
                        : "The Relay will apply these limits to the database."}
                </p>
              ) : null}
            </>
          ) : (
            <p className="type-support text-muted-foreground">
              These settings already match.
            </p>
          )}
        </div>
        <DialogFooter className="shrink-0 flex-row justify-end">
          <Button variant="outline" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            disabled={
              !paths.length || saving || result.isFetching || result.isError
            }
            onClick={() => restore.mutate()}
          >
            {saving ? <LoaderCircle className="animate-spin" /> : <RotateCcw />}
            Roll back
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ChangeValues({ change }: { change: Change }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2 wrap-anywhere tabular-nums">
      <span className="text-muted-foreground">
        {value(change.path, change.before)}
      </span>
      <ArrowRight
        aria-label="changed to"
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      <span className="font-medium text-foreground">
        {value(change.path, change.after)}
      </span>
    </span>
  )
}

function ChangeList({
  changes,
  selection,
}: {
  changes: Change[]
  selection?: {
    paths: string[]
    toggle: (path: string) => void
    saving: boolean
  }
}) {
  return (
    <div className="divide-y rounded-md border border-border/80 bg-background/40">
      {changes.map((c) => (
        <div
          key={c.path}
          className="flex min-w-0 items-center gap-2.5 px-3 py-2.5"
        >
          {selection ? (
            <input
              type="checkbox"
              aria-label={fieldLabel(c.path)}
              checked={selection.paths.includes(c.path)}
              disabled={selection.saving}
              onChange={() => selection.toggle(c.path)}
              className="size-4 shrink-0 cursor-pointer accent-primary"
            />
          ) : null}
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[0.8125rem]">
            <span className="wrap-anywhere text-muted-foreground">
              {fieldLabel(c.path)}
            </span>
            <ChangeValues change={c} />
          </div>
        </div>
      ))}
    </div>
  )
}

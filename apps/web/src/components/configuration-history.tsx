import * as React from "react"
import {
  useInfiniteQuery,
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query"
import {
  Bookmark,
  EllipsisVertical,
  ArrowRight,
  History,
  RotateCcw,
  LoaderCircle,
} from "lucide-react"
import { RelativeTime } from "@/components/relative-time"
import { InstanceCard } from "@/components/instance-card"
import { Input } from "@workspace/ui/components/input"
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
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@workspace/ui/components/dropdown-menu"
import { useRowMenuDialogs } from "@/components/data-table"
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
  nameCheckpoint,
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

export function HistoryButton({ target }: { target: Subject }) {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Configuration history"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            onClick={() => setOpen(true)}
          >
            <History />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Configuration history</TooltipContent>
      </Tooltip>
      {open ? (
        <HistoryDialog target={target} onClose={() => setOpen(false)} />
      ) : null}
    </>
  )
}

function useConfigurationHistory(target: HistoryTarget, section: Section) {
  const { id, kind, relayId } = target
  const data = { id, kind, relayId, section }
  return useInfiniteQuery({
    enabled: kind !== "relay" || section === "name",
    queryKey: ["configuration-history", data],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      getConfigurationHistory({ data: { ...data, before: pageParam } }),
    getNextPageParam: (page) =>
      page.more ? page.revisions.at(-1)?.version : undefined,
    gcTime: 0,
    retry: false,
  })
}

type ActivityRevision = Pick<
  Revision,
  "version" | "at" | "actor" | "source" | "from" | "changes"
>
type Restore = { version: number; revert?: Change[] }

export function HistoryDialog({
  target,
  initialSection = "name",
  event,
  onClose,
}: {
  target: Subject
  initialSection?: Section
  event?: ActivityRevision
  onClose: () => void
}) {
  const [section, setSection] = React.useState<Section>(initialSection)
  const titleRef = React.useRef<HTMLHeadingElement>(null)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        initialFocus={titleRef}
        className="flex h-[min(34rem,calc(100dvh-2rem))] min-w-0 flex-col gap-0 overflow-hidden bg-[color-mix(in_oklab,var(--surface-overlay)_97%,transparent)] p-0 sm:max-w-[min(45rem,calc(100%-2rem))] data-[nested-dialog-open]:[&>button.absolute]:invisible"
      >
        <DialogHeader className="shrink-0 gap-3 px-4 py-4 sm:px-5">
          <DialogTitle
            ref={titleRef}
            tabIndex={-1}
            className="pr-7 outline-none"
          >
            Configuration history
          </DialogTitle>
          <DialogDescription className="sr-only">
            {target.name} · {sectionLabel[section]}
          </DialogDescription>
          <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <InstanceCard
              className="min-w-0 sm:flex-1"
              instance={target}
              name={target.name}
              meta={target.id}
              metaClassName="font-mono"
              showFavorite={false}
              showStatus={false}
            />
            {target.kind !== "relay" ? (
              <div
                role="group"
                aria-label="Settings"
                className="flex shrink-0 gap-0.5 rounded-md border bg-background/45 p-0.5"
              >
                {(Object.keys(sectionLabel) as Section[]).map((s) => (
                  <Button
                    key={s}
                    variant={section === s ? "secondary" : "ghost"}
                    size="sm"
                    className="h-7 flex-1 px-2 text-xs aria-pressed:text-primary-ink"
                    aria-pressed={section === s}
                    onClick={() => setSection(s)}
                  >
                    {sectionLabel[s]}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        </DialogHeader>
        <HistoryTable
          target={target}
          section={section}
          event={section === initialSection ? event : undefined}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  )
}

function HistoryTable({
  target,
  section,
  event,
  onClose,
}: {
  target: Subject
  section: Section
  event?: ActivityRevision
  onClose: () => void
}) {
  const { id, kind, relayId } = target
  const data = { id, kind, relayId, section }
  // Keep both sections available only for the lifetime of this dialog.
  const names = useConfigurationHistory(target, "name")
  const limits = useConfigurationHistory(target, "limits")
  const history = section === "name" ? names : limits
  const rows = history.data?.pages.flatMap((page) => page.revisions) ?? []
  const writable = history.data?.pages[0]?.writable
  const [restore, setRestore] = React.useState<Restore>()
  const [checkpoint, setCheckpoint] = React.useState<number>()
  const scroll = React.useRef<HTMLDivElement>(null)
  const highlighted = React.useRef<HTMLTableRowElement>(null)
  const positions = React.useRef<Partial<Record<Section, number>>>({})
  const loaded = !history.isPending
  React.useLayoutEffect(() => {
    if (!loaded || !scroll.current) return
    const top = positions.current[section]
    scroll.current.scrollTop = top ?? 0
    if (top === undefined)
      highlighted.current?.scrollIntoView({ block: "nearest" })
  }, [section, loaded])

  // An Activity event can predate the oldest loaded page or outlive the
  // instance. Its recorded diff remains readable even without history access.
  const outsidePage =
    event && loaded && !rows.some((row) => row.version === event.version)
  const latest = rows[0]
  function renderRevision(
    row: ActivityRevision & { checkpoint?: string | null }
  ) {
    const active = row.version === event?.version
    const when = (
      <RelativeTime
        timestamp={row.at}
        className="type-meta text-muted-foreground"
      />
    )
    const origin =
      row.source === "observed"
        ? "Detected "
        : row.source === "cli"
          ? "CLI · "
          : ""
    const currentName = latest?.changes[0]?.after
    const canRestore =
      row.version !== latest?.version &&
      (section !== "name" || row.changes[0]?.after !== currentName)
    const canRevert =
      section !== "name" || row.changes[0]?.before !== currentName
    return (
      <tr
        key={row.version}
        ref={active ? highlighted : undefined}
        aria-current={active ? "true" : undefined}
        className="scroll-mt-10 align-middle hover:bg-muted/20 aria-[current=true]:bg-primary/7 aria-[current=true]:shadow-[inset_2px_0_var(--primary)]"
      >
        <td className="pl-3 font-mono text-xs wrap-anywhere text-muted-foreground sm:pl-5">
          v{row.version}
        </td>
        <td className="py-3 pr-2">
          {row.checkpoint ? (
            <div className="mb-1 flex items-center gap-1.5 font-medium wrap-anywhere text-primary-ink">
              <Bookmark className="size-3.5 shrink-0" />
              {row.checkpoint}
            </div>
          ) : null}
          <div className="space-y-1">
            {row.changes.map((change) => (
              <div
                key={change.path}
                className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5"
              >
                {section === "limits" ? (
                  <span className="type-meta wrap-anywhere text-muted-foreground">
                    {fieldLabel(change.path)}
                  </span>
                ) : null}
                <ChangeValues change={change} />
              </div>
            ))}
          </div>
          {row.from !== null ? (
            <div className="type-meta mt-1 text-muted-foreground">
              Restored from {versionName(row.from)}
            </div>
          ) : null}
          <div className="type-meta mt-1 flex flex-wrap gap-x-1 text-muted-foreground sm:hidden">
            <span className="wrap-anywhere">{row.actor}</span>
            <span>
              · {origin}
              {when}
            </span>
          </div>
        </td>
        <td className="hidden py-2 pr-2 sm:table-cell">
          <div className="wrap-anywhere">{row.actor}</div>
          <div className="type-meta text-muted-foreground">
            {origin}
            {when}
          </div>
        </td>
        <td className="pr-2 text-right sm:pr-3">
          {writable && latest ? (
            <RevisionMenu
              version={row.version}
              restore={
                canRestore
                  ? () => setRestore({ version: row.version })
                  : undefined
              }
              revert={
                canRevert
                  ? () =>
                      setRestore({
                        version: row.version - 1,
                        revert: row.changes,
                      })
                  : undefined
              }
              checkpoint={
                row.checkpoint !== null
                  ? undefined
                  : () => setCheckpoint(row.version)
              }
            />
          ) : null}
        </td>
      </tr>
    )
  }
  return (
    <>
      <div
        className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto overscroll-contain border-t"
        ref={scroll}
        onScroll={(e) => {
          positions.current[section] = e.currentTarget.scrollTop
        }}
      >
        <table
          aria-label={sectionLabel[section] + " history"}
          className="w-full table-fixed border-separate border-spacing-0 text-left text-[0.8125rem] [&_td]:border-b [&_td]:border-border/60"
        >
          <thead className="type-technical-label sticky top-0 z-10 bg-background text-muted-foreground uppercase shadow-[0_1px_0_var(--border)]">
            <tr className="h-9 bg-muted/20">
              <th className="w-14 pl-3 font-medium sm:w-24 sm:pl-5">
                <span className="max-sm:sr-only">Version</span>
                <span aria-hidden className="sm:hidden">
                  Ver.
                </span>
              </th>
              <th className="font-medium">Change</th>
              <th className="hidden w-44 font-medium sm:table-cell">
                Changed by
              </th>
              <th className="w-11 sm:w-12">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {history.isPending
              ? [1, 2, 3, 4, 5].map((n) => (
                  <tr key={n} aria-hidden className="h-16">
                    <td className="pl-3 sm:pl-5">
                      <div className="h-3 w-5 rounded bg-muted/40" />
                    </td>
                    <td>
                      <div className="h-3 w-2/3 rounded bg-muted/40" />
                    </td>
                    <td className="hidden sm:table-cell">
                      <div className="h-3 w-24 rounded bg-muted/40" />
                    </td>
                    <td />
                  </tr>
                ))
              : rows.map(renderRevision)}
            {outsidePage ? renderRevision(event) : null}
            {history.hasNextPage ? (
              <tr>
                <td colSpan={4} className="p-2 text-center">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={history.isFetchingNextPage}
                    onClick={() => void history.fetchNextPage()}
                  >
                    Load older versions
                  </Button>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {history.isError ? (
          <Message>{history.error.message}</Message>
        ) : loaded && !rows.length && !event ? (
          <Message>
            Changes to {sectionLabel[section].toLowerCase()} will appear here.
          </Message>
        ) : null}
      </div>
      {restore ? (
        <RestoreDialog
          view={restore}
          target={data}
          onCancel={() => setRestore(undefined)}
          onClose={onClose}
        />
      ) : null}
      {checkpoint !== undefined ? (
        <CheckpointDialog
          target={data}
          version={checkpoint}
          onClose={() => setCheckpoint(undefined)}
        />
      ) : null}
    </>
  )
}

function RevisionMenu({
  version,
  restore,
  revert,
  checkpoint,
}: {
  version: number
  restore?: () => void
  revert?: () => void
  checkpoint?: () => void
}) {
  const menu = useRowMenuDialogs()
  if (!restore && !revert && !checkpoint) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Actions for v${version}`}
        >
          <EllipsisVertical />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={menu.onCloseAutoFocus}>
        {restore ? (
          <DropdownMenuItem onSelect={menu.openAfterClose(restore)}>
            <History />
            Restore this version
          </DropdownMenuItem>
        ) : null}
        {revert ? (
          <DropdownMenuItem onSelect={menu.openAfterClose(revert)}>
            <RotateCcw />
            Revert this change
          </DropdownMenuItem>
        ) : null}
        {checkpoint ? (
          <DropdownMenuItem onSelect={menu.openAfterClose(checkpoint)}>
            <Bookmark />
            Name checkpoint
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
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
  view,
  target,
  onCancel,
  onClose,
}: {
  view: Restore
  target: HistoryTarget & { section: Section }
  onCancel: () => void
  onClose: () => void
}) {
  const client = useQueryClient()
  const { version, revert } = view
  const [toggled, setToggled] = React.useState<string[]>([])
  const result = useQuery({
    queryKey: ["configuration-compare", target, version],
    queryFn: () => compareConfiguration({ data: { ...target, version } }),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const changes = (result.data?.changes ?? []).filter(
    (c) => !revert || revert.some((row) => row.path === c.path)
  )
  const conflicts = changes.filter((c) =>
    revert?.some((row) => row.path === c.path && row.after !== c.before)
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
            {revert ? "Revert change" : "Restore version"}
          </DialogTitle>
          <DialogDescription>
            {revert
              ? `Undo the changes made in v${version + 1}.`
              : `Restore ${sectionLabel[target.section].toLowerCase()} from ${versionName(version)}.`}{" "}
            This creates a new version.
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
            {revert ? "Revert" : "Restore"}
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

function CheckpointDialog({
  target,
  version,
  onClose,
}: {
  target: HistoryTarget & { section: Section }
  version: number
  onClose: () => void
}) {
  const [name, setName] = React.useState("")
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: () => nameCheckpoint({ data: { ...target, version, name } }),
    onSuccess: () => {
      onClose()
      void client.invalidateQueries({
        queryKey: ["configuration-history", target],
      })
      showToast({ type: "success", message: "Checkpoint saved" })
    },
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose()
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Name checkpoint</DialogTitle>
          <DialogDescription>
            Save a name for {sectionLabel[target.section].toLowerCase()} at v
            {version}.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            save.mutate()
          }}
        >
          <Input
            aria-label="Checkpoint name"
            placeholder="Before upgrade"
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {save.isError ? <p role="alert">{save.error.message}</p> : null}
          <DialogFooter>
            <Button type="submit" disabled={!name.trim() || save.isPending}>
              Save checkpoint
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

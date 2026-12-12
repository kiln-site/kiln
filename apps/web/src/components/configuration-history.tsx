import * as React from "react"
import {
  useInfiniteQuery,
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query"
import {
  Bookmark,
  ArrowLeft,
  ArrowRight,
  History,
  RotateCcw,
  GitCompareArrows,
  LoaderCircle,
} from "lucide-react"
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
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
} from "@workspace/ui/components/select"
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
type View =
  | { mode: "history" }
  | { mode: "compare"; version: number; against: number }
  | { mode: "restore"; version: number; revert?: Change[] }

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

export function useConfigurationHistory(
  target: HistoryTarget,
  section: Section
) {
  const { id, kind, relayId } = target
  const data = { id, kind, relayId, section }
  return useInfiniteQuery({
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

export function HistoryDialog({
  target,
  initialSection = "name",
  initialVersion,
  revert,
  onClose,
}: {
  target: Subject
  initialSection?: Section
  initialVersion?: number
  revert?: { version: number; changes: Change[] }
  onClose: () => void
}) {
  const [section, setSection] = React.useState<Section>(initialSection)
  const [view, setView] = React.useState<View>(() =>
    revert
      ? { mode: "restore", version: revert.version - 1, revert: revert.changes }
      : { mode: "history" }
  )
  const [saving, setSaving] = React.useState(false)
  const { id, kind, relayId } = target
  const data = { id, kind, relayId, section }
  const history = useConfigurationHistory(target, section)
  const revisions = history.data?.pages.flatMap((page) => page.revisions) ?? []
  const writable = history.data?.pages[0]?.writable
  const back = () => setView({ mode: "history" })
  const [selected, setSelected] = React.useState(initialVersion)
  const titleRef = React.useRef<HTMLHeadingElement>(null)
  const active = revisions.find((r) => r.version === selected) ?? revisions[0]
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent
        initialFocus={titleRef}
        showCloseButton={!saving}
        className="flex h-[min(36rem,calc(100dvh-2rem))] min-w-0 flex-col gap-0 overflow-hidden bg-[color-mix(in_oklab,var(--surface-overlay)_97%,transparent)] p-0 sm:max-w-xl"
      >
        <DialogHeader className="shrink-0 gap-3 border-b px-5 py-4 [@media(max-height:500px)]:gap-1 [@media(max-height:500px)]:py-2">
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            {view.mode === "history"
              ? "Configuration history"
              : view.mode === "compare"
                ? "Compare versions"
                : view.revert
                  ? "Revert change"
                  : "Restore version"}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {target.name} · {sectionLabel[section]}
          </DialogDescription>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <InstanceCard
              className="min-w-0 flex-1 basis-36"
              instance={target}
              name={target.name}
              meta={id}
              metaClassName="font-mono"
              showFavorite={false}
              showStatus={false}
            />
            {view.mode === "history" && kind !== "relay" ? (
              <div className="flex gap-0.5 rounded-md border bg-background/45 p-0.5">
                {(Object.keys(sectionLabel) as Section[]).map((s) => (
                  <Button
                    key={s}
                    variant={section === s ? "secondary" : "ghost"}
                    size="sm"
                    className="h-7 px-2 text-xs aria-pressed:text-primary-ink"
                    aria-pressed={section === s}
                    onClick={() => {
                      setSection(s)
                      setSelected(undefined)
                    }}
                  >
                    {sectionLabel[s]}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        </DialogHeader>
        {view.mode === "history" ? (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto p-3" key={section}>
              {history.isPending ? (
                <Message>Loading history…</Message>
              ) : history.isError ? (
                <Message>{history.error.message}</Message>
              ) : !revisions.length ? (
                <Message>
                  Changes to {sectionLabel[section].toLowerCase()} will appear
                  here.
                </Message>
              ) : (
                revisions.map((revision, i) => (
                  <button
                    key={revision.operationId}
                    type="button"
                    className="mb-1 flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-md border border-transparent p-3 text-left transition-colors outline-none hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset aria-pressed:border-primary/25 aria-pressed:bg-primary/5"
                    aria-pressed={active === revision}
                    onClick={() => setSelected(revision.version)}
                  >
                    <span className="flex h-8 min-w-9 shrink-0 items-center justify-center rounded-md border bg-background/45 px-1 font-mono text-xs text-muted-foreground in-aria-pressed:text-primary-ink">
                      v{revision.version}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-[0.8125rem] font-semibold">
                        {revision.checkpoint ? (
                          <Bookmark className="size-3.5 shrink-0 text-primary-ink" />
                        ) : null}
                        <span className="truncate">
                          {revision.checkpoint ??
                            (revision.from !== null
                              ? "Restored from " + versionName(revision.from)
                              : revision.actor)}
                        </span>
                        {i === 0 ? (
                          <span className="type-meta shrink-0 text-primary-ink">
                            Latest
                          </span>
                        ) : null}
                      </span>
                      <span className="type-meta block truncate text-muted-foreground">
                        {revision.checkpoint || revision.from !== null
                          ? revision.actor + " · "
                          : null}
                        {revision.source === "observed"
                          ? "Detected "
                          : revision.source === "cli"
                            ? "CLI · "
                            : ""}
                        {new Date(revision.at).toLocaleString(undefined, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                      </span>
                    </span>
                    <span className="type-meta max-w-[35%] truncate text-muted-foreground">
                      {revision.changes.length === 1 && revision.changes[0]
                        ? value(
                            revision.changes[0].path,
                            revision.changes[0].after
                          )
                        : revision.changes.length + " changes"}
                    </span>
                  </button>
                ))
              )}
              {history.hasNextPage ? (
                <Button
                  className="m-2"
                  variant="outline"
                  size="sm"
                  disabled={history.isFetchingNextPage}
                  onClick={() => void history.fetchNextPage()}
                >
                  Load older versions
                </Button>
              ) : null}
            </div>
            {active ? (
              <>
                <div className="flex h-[min(9rem,25dvh)] shrink-0 flex-col gap-2 border-t px-4 py-3">
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <h3 className="truncate text-[0.8125rem] font-semibold">
                      Changes in v{active.version}
                    </h3>
                    <span className="type-meta truncate text-muted-foreground">
                      {active.from !== null
                        ? "Restored from " + versionName(active.from)
                        : active.actor}
                    </span>
                  </div>
                  <div key={active.version} className="min-h-0 overflow-y-auto">
                    <ChangeList changes={active.changes} />
                  </div>
                </div>
                <DialogFooter className="mx-0 mb-0 shrink-0 flex-row flex-wrap items-center gap-1 px-3 py-3 sm:justify-start">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setView({
                        mode: "compare",
                        version: active.version,
                        against: active.version - 1,
                      })
                    }
                  >
                    <GitCompareArrows />
                    Compare
                  </Button>
                  {writable && !active.checkpoint ? (
                    <CheckpointButton target={data} version={active.version} />
                  ) : null}
                  {writable ? (
                    <>
                      <Button
                        className="ml-auto"
                        variant={active === revisions[0] ? "default" : "ghost"}
                        size="sm"
                        onClick={() =>
                          setView({
                            mode: "restore",
                            version: active.version - 1,
                            revert: active.changes,
                          })
                        }
                      >
                        <RotateCcw />
                        Revert
                      </Button>
                      {active !== revisions[0] ? (
                        <Button
                          size="sm"
                          onClick={() =>
                            setView({
                              mode: "restore",
                              version: active.version,
                            })
                          }
                        >
                          Restore v{active.version}
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                </DialogFooter>
              </>
            ) : null}
          </>
        ) : (
          <VersionPreview
            key={JSON.stringify(view)}
            view={view}
            target={data}
            revisions={revisions}
            writable={Boolean(writable)}
            setView={setView}
            back={back}
            saving={saving}
            setSaving={setSaving}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <div className="type-support grid h-full place-content-center p-6 text-center text-muted-foreground">
      {children}
    </div>
  )
}

function versionName(version: number) {
  return version === 0 ? "Original" : `v${version}`
}

function VersionPreview({
  view,
  target,
  revisions,
  writable,
  back,
  setView,
  saving,
  setSaving,
  onClose,
}: {
  view: Exclude<View, { mode: "history" }>
  target: HistoryTarget & { section: Section }
  revisions: Revision[]
  writable: boolean
  back: () => void
  setView: (v: View) => void
  saving: boolean
  setSaving: (saving: boolean) => void
  onClose: () => void
}) {
  const client = useQueryClient()
  const { version } = view
  const compare = view.mode === "compare"
  const against = compare ? view.against : undefined
  const [toggled, setToggled] = React.useState<string[]>([])
  const result = useQuery({
    queryKey: ["configuration-compare", target, version, against],
    queryFn: () =>
      compareConfiguration({ data: { ...target, version, against } }),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const revert = compare ? undefined : view.revert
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
    onMutate: () => setSaving(true),
    onError: (error) => {
      // Never retry a refused patch from the same stale preview.
      void client.invalidateQueries({
        queryKey: ["configuration-history", target],
      })
      back()
      showToast({ type: "error", message: error.message })
    },
    onSettled: () => setSaving(false),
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
  const options = [
    ...new Set([...revisions.map((r) => r.version), version, against ?? 0, 0]),
  ].sort((a, b) => b - a)
  const picker = (side: "version" | "against", n: number) => (
    <Select
      value={String(n)}
      onValueChange={(v) => {
        if (compare) setView({ ...view, [side]: Number(v) })
      }}
    >
      <SelectTrigger
        className="max-w-[46%] min-w-0 [&>span]:truncate"
        aria-label={side === "version" ? "To version" : "From version"}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option} value={String(option)}>
            {versionName(option)}{" "}
            {revisions.find((r) => r.version === option)?.checkpoint}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
  return (
    <>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        {compare ? (
          <div className="flex items-center gap-2">
            {picker("against", view.against)}
            <ArrowRight className="size-4 text-muted-foreground" />
            {picker("version", version)}
          </div>
        ) : (
          <p className="type-support">
            Restore selected settings from{" "}
            <strong>{versionName(version)}</strong> as a new version. Other
            settings will stay as they are.
          </p>
        )}
        {result.isPending ? (
          <Message>Comparing settings…</Message>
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
              {...(!compare && {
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
            {!compare && target.section === "limits" ? (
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
            {compare
              ? "These versions have the same settings."
              : "These settings already match."}
          </p>
        )}
      </div>
      <DialogFooter className="mx-0 mb-0">
        <Button variant="outline" disabled={saving} onClick={back}>
          <ArrowLeft />
          History
        </Button>
        {writable ? (
          compare ? (
            <Button
              disabled={!changes.length}
              onClick={() => setView({ mode: "restore", version })}
            >
              Review restore
            </Button>
          ) : (
            <Button
              disabled={!paths.length || saving || result.isFetching}
              onClick={() => restore.mutate()}
            >
              {saving ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <RotateCcw />
              )}
              Restore selected
            </Button>
          )
        ) : null}
      </DialogFooter>
    </>
  )
}

export function ChangeList({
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
            <span className="flex min-w-0 items-center gap-2 text-right wrap-anywhere tabular-nums">
              <span className="text-muted-foreground">
                {value(c.path, c.before)}
              </span>
              <ArrowRight
                aria-label="changed to"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="font-medium text-foreground">
                {value(c.path, c.after)}
              </span>
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}

function CheckpointButton({
  target,
  version,
}: {
  target: HistoryTarget & { section: Section }
  version: number
}) {
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState("")
  const client = useQueryClient()
  const save = useMutation({
    mutationFn: () => nameCheckpoint({ data: { ...target, version, name } }),
    onSuccess: () => {
      setOpen(false)
      void client.invalidateQueries({
        queryKey: ["configuration-history", target],
      })
      showToast({ type: "success", message: "Checkpoint saved" })
    },
  })
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Name checkpoint v${version}`}
            onClick={() => setOpen(true)}
          >
            <Bookmark />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Name checkpoint</TooltipContent>
      </Tooltip>
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>Name checkpoint</DialogTitle>
              <DialogDescription>
                Save a name for {sectionLabel[target.section].toLowerCase()} at
                v{version}.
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
      ) : null}
    </>
  )
}

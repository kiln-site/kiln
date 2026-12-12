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

export function HistoryDialog({
  target,
  initial,
  onClose,
}: {
  target: Subject
  initial?: { section: Section; version: number }
  onClose: () => void
}) {
  const [section, setSection] = React.useState<Section>(
    initial?.section ?? "name"
  )
  const [focus, setFocus] = React.useState(initial?.version)
  const [view, setView] = React.useState<View>({ mode: "history" })
  const [saving, setSaving] = React.useState(false)
  const { id, kind, relayId } = target
  const data = { id, kind, relayId, section }
  const history = useInfiniteQuery({
    queryKey: ["configuration-history", data, focus],
    initialPageParam: focus === undefined ? undefined : focus + 1,
    queryFn: ({ pageParam }) =>
      getConfigurationHistory({ data: { ...data, before: pageParam } }),
    getNextPageParam: (page) =>
      page.more ? page.revisions.at(-1)?.version : undefined,
    gcTime: 0,
  })
  const revisions = history.data?.pages.flatMap((page) => page.revisions) ?? []
  const writable = history.data?.pages[0]?.writable
  const back = () => {
    setFocus(undefined)
    setView({ mode: "history" })
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent
        showCloseButton={!saving}
        className={`flex ${focus === undefined ? "h-[min(36rem,calc(100dvh-2rem))]" : "h-[min(29rem,calc(100dvh-2rem))]"} min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl`}
      >
        <DialogHeader className="gap-1 border-b px-5 py-4 pr-12">
          <div className="type-technical-label flex items-center gap-2 text-primary-ink">
            <History className="size-3.5" />
            Configuration history
          </div>
          <DialogTitle className="truncate">
            {view.mode === "history"
              ? target.name
              : view.mode === "compare"
                ? "Compare versions"
                : view.revert
                  ? "Revert change"
                  : "Restore version"}
          </DialogTitle>
          <DialogDescription className="truncate">
            {view.mode === "history"
              ? `Kiln ID · ${id}`
              : `${target.name} · ${sectionLabel[section]}`}
          </DialogDescription>
        </DialogHeader>
        {view.mode === "history" ? (
          <>
            <div className="flex items-center gap-2 border-b px-5 py-2 [&_button[aria-pressed=true]]:text-primary-ink">
              {(kind === "relay"
                ? ["name" as const]
                : (Object.keys(sectionLabel) as Section[])
              ).map((s) => (
                <Button
                  key={s}
                  variant={section === s ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={s === section}
                  onClick={() => {
                    setSection(s)
                    setFocus(undefined)
                  }}
                >
                  {sectionLabel[s]}
                </Button>
              ))}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto" key={section}>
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
                (focus === undefined ? revisions : revisions.slice(0, 1)).map(
                  (revision, i) => (
                    <article
                      key={revision.operationId}
                      className="space-y-3 border-b border-border/60 px-5 py-4"
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="rounded border bg-muted/40 px-1.5 py-0.5 font-mono text-xs font-semibold">
                          v{revision.version}
                        </span>
                        {i === 0 && focus === undefined ? (
                          <span className="type-meta font-medium text-primary-ink">
                            Latest
                          </span>
                        ) : null}
                        <span className="truncate text-xs font-semibold">
                          {revision.actor}
                        </span>
                        <span className="type-meta text-muted-foreground">
                          {revision.source === "observed"
                            ? null
                            : revision.source === "cli"
                              ? "CLI"
                              : "Web"}
                        </span>
                        <time className="type-meta ml-auto text-muted-foreground">
                          {revision.source === "observed" ? "Detected " : null}
                          {new Date(revision.at).toLocaleString(undefined, {
                            dateStyle: "medium",
                            timeStyle: "short",
                          })}
                        </time>
                      </div>
                      {revision.checkpoint ? (
                        <p className="flex items-center gap-2 text-sm font-medium wrap-anywhere">
                          <Bookmark className="size-4 shrink-0 text-primary-ink" />
                          {revision.checkpoint}
                        </p>
                      ) : null}
                      {revision.from !== null ? (
                        <p className="type-meta text-muted-foreground">
                          Restored from {versionName(revision.from)}
                        </p>
                      ) : null}
                      <ChangeList changes={revision.changes} />
                      <div className="-ml-2 flex flex-wrap gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setFocus(undefined)
                            setView({
                              mode: "compare",
                              version: revision.version,
                              against: revision.version - 1,
                            })
                          }}
                        >
                          <GitCompareArrows />
                          Compare
                        </Button>
                        {writable ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              setView({
                                mode: "restore",
                                version: revision.version - 1,
                                revert: revision.changes,
                              })
                            }
                          >
                            <RotateCcw />
                            Revert
                          </Button>
                        ) : null}
                        {writable && !revision.checkpoint ? (
                          <CheckpointButton
                            target={data}
                            version={revision.version}
                          />
                        ) : null}
                        {writable && i > 0 ? (
                          <Button
                            className="ml-auto"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setView({
                                mode: "restore",
                                version: revision.version,
                              })
                            }
                          >
                            Restore v{revision.version}
                          </Button>
                        ) : null}
                      </div>
                    </article>
                  )
                )
              )}
              {focus === undefined && history.hasNextPage ? (
                <Button
                  className="m-4"
                  variant="outline"
                  size="sm"
                  disabled={history.isFetchingNextPage}
                  onClick={() => void history.fetchNextPage()}
                >
                  Load older versions
                </Button>
              ) : null}
            </div>
            {focus !== undefined ? (
              <DialogFooter className="mx-0 mb-0">
                <Button variant="outline" onClick={back}>
                  View full history
                </Button>
              </DialogFooter>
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
  const restore = useMutation({
    mutationFn: async () => {
      if (!result.data) throw new Error("Review this version again")
      await restoreConfiguration({
        data: { ...target, version, head: result.data.head, paths },
      })
    },
    onMutate: () => setSaving(true),
    onError: () => {
      void client.invalidateQueries({
        queryKey: ["configuration-history", target],
      })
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
                    ? "Removing a CPU or memory limit takes effect on the next deployment."
                    : changes.some(
                          (c) =>
                            paths.includes(c.path) &&
                            c.path !== "diskBytes" &&
                            c.after === null
                        )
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
        {restore.isError ? (
          <p role="alert" className="type-support text-destructive">
            {restore.error.message}
          </p>
        ) : null}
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
    <div className="divide-y rounded-lg border bg-background/40">
      {changes.map((c) => (
        <div key={c.path} className="flex items-center gap-3 px-3 py-2.5">
          {selection ? (
            <input
              type="checkbox"
              aria-label={fieldLabel(c.path)}
              checked={selection.paths.includes(c.path)}
              disabled={selection.saving}
              onChange={() => selection.toggle(c.path)}
              className="size-4 shrink-0 accent-primary"
            />
          ) : null}
          <div className="min-w-0 flex-1 space-y-1">
            <p className="type-technical-label wrap-anywhere text-muted-foreground">
              {fieldLabel(c.path)}
            </p>
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-sm wrap-anywhere">
              <span className="text-muted-foreground">
                {value(c.path, c.before)}
              </span>
              <ArrowRight className="size-3.5 text-muted-foreground" />
              <span className="font-medium text-primary-ink">
                {value(c.path, c.after)}
              </span>
            </div>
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

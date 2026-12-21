import {
  appIdFromFileRoot,
  appVolumeFromFileRoot,
} from "@workspace/contracts/app-keys"
import { useFileRootPath } from "@/components/files/file-root-context"
import { FilePageContent } from "@/components/files/file-page-content"
import * as React from "react"
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query"
import { isRelayFileRoot } from "@workspace/contracts/app-keys"
import type { RelayFileEntry } from "@workspace/contracts"
import {
  ArrowDownUp,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  FilePlus,
  Folder,
  FolderPlus,
  LoaderCircle,
  Upload,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { FileActionsMenu } from "@/components/files/file-actions-menu"
import { FileTypeIcon } from "@/components/files/file-type-icon"
import { selectedUploadFiles } from "@/components/files/file-upload-selection"
import {
  type FileActionsController,
  directoryPath,
  folderInputAttributes,
} from "@/components/files/file-tree-utils"
import {
  FileDropOverlay,
  type UploadFiles,
  useFileDropTarget,
} from "@/components/files/file-upload"
import type { FileTreeIndex } from "@/components/files/file-tree-index"
import {
  directoryPageEntries,
  directorySizeBatches,
  relayDirectorySizesQueryOptions,
} from "@/components/files/file-query-options"
import { shortRelativeFileTime } from "@/components/files/file-time"
import {
  fileEditorHeaderClassName,
  fileEditorHeaderContentClassName,
  FileToolbarIdentity,
  FileTreeRevealButton,
} from "@/components/files/file-viewer-toolbar"

function formatName(path: string) {
  return path.split("/").filter(Boolean).at(-1) ?? path
}

interface DirectoryEntry {
  kind: "directory" | "file"
  modifiedAt: number
  name: string
  path: string
  size: number | null
}

type DirectorySortKey = "modifiedAt" | "name" | "size"
type DirectorySortDirection = "ascending" | "descending"
const directoryEntryBatchSize = 128

const fileModifiedAtFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
})

function formatFileSize(bytes: number | null): string {
  if (bytes === null) return "—"
  if (bytes < 1_024) return `${bytes} B`
  const units = ["KiB", "MiB", "GiB", "TiB"] as const
  let value = bytes / 1_024
  let unit: (typeof units)[number] = units[0]
  for (const candidate of units.slice(1)) {
    if (value < 1_024) break
    value /= 1_024
    unit = candidate
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`
}

function formatFileModifiedAt(modifiedAt: number): string {
  if (modifiedAt <= 0) return "—"
  return (
    shortRelativeFileTime(modifiedAt) ??
    fileModifiedAtFormatter.format(modifiedAt)
  )
}

function FileModifiedAtTime({ modifiedAt }: { modifiedAt: number }) {
  if (modifiedAt <= 0) {
    return (
      <span className="type-code truncate pr-2 text-muted-foreground">—</span>
    )
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time
          className="type-code cursor-help truncate pr-2 text-muted-foreground"
          dateTime={new Date(modifiedAt).toISOString()}
          suppressHydrationWarning
        >
          {formatFileModifiedAt(modifiedAt)}
        </time>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        <span suppressHydrationWarning>
          {fileModifiedAtFormatter.format(modifiedAt)}
        </span>
      </TooltipContent>
    </Tooltip>
  )
}

const emptyEntries: ReadonlyArray<RelayFileEntry> = []
const noSizeBatches: Array<ReadonlyArray<string>> = []
const noSizes = () => null
const selectSizes = (data: { sizes: Record<string, number> }) => data.sizes
const combineSizes = (
  results: ReadonlyArray<{ data?: Record<string, number> | null }>
): Record<string, number> =>
  Object.assign({}, ...results.map((result) => result.data))

const DirectorySizeCell = React.memo(function DirectorySizeCell({
  fileIndex,
  path,
  paths,
}: {
  fileIndex: FileTreeIndex
  path: string
  paths: ReadonlyArray<string>
}) {
  const { data: size } = useQuery({
    ...relayDirectorySizesQueryOptions(
      fileIndex.queryClient,
      fileIndex.relayId,
      fileIndex.instanceId,
      paths
    ),
    enabled: false,
    refetchInterval: false,
    notifyOnChangeProps: ["data"],
    select: React.useCallback(
      (data: { sizes: Record<string, number> }) => data.sizes[path] ?? null,
      [path]
    ),
  })
  return (
    <span className="type-code text-muted-foreground">
      {formatFileSize(size ?? null)}
    </span>
  )
})

function FileSizeCell({
  entry,
  fileIndex,
  sizeBatches,
}: {
  entry: DirectoryEntry
  fileIndex: FileTreeIndex
  sizeBatches: Array<ReadonlyArray<string>>
}) {
  if (entry.kind === "directory") {
    return (
      <DirectorySizeCell
        fileIndex={fileIndex}
        path={entry.path}
        paths={sizeBatches.find((batch) => batch.includes(entry.path)) ?? []}
      />
    )
  }
  return (
    <span className="type-code text-muted-foreground">
      {formatFileSize(entry.size)}
    </span>
  )
}

function useFileDirectory(
  fileIndex: FileTreeIndex,
  directory: string,
  enabled = true
) {
  const query = useInfiniteQuery({
    ...fileIndex.directoryOptions(directory),
    enabled,
    select: directoryPageEntries,
  })
  const entries = query.data ?? emptyEntries
  // The Relay doesn't size host directories, so don't ask.
  const sizeBatches = React.useMemo(
    () =>
      isRelayFileRoot(fileIndex.instanceId)
        ? noSizeBatches
        : directorySizeBatches(entries),
    [entries, fileIndex.instanceId]
  )
  // Poll without subscribing the directory list to size updates. Each size cell selects its own value.
  useQueries({
    queries: sizeBatches.map((paths) => ({
      ...relayDirectorySizesQueryOptions(
        fileIndex.queryClient,
        fileIndex.relayId,
        fileIndex.instanceId,
        paths
      ),
      enabled,
      notifyOnChangeProps: [] as const,
    })),
  })
  return {
    entries,
    sizeBatches,
    complete: !query.hasNextPage && !!query.data,
    error: query.error,
    loading: query.isPending || query.isFetchingNextPage,
    // The first page, or the error instead of it, is on screen.
    settled: !query.isPending,
  }
}

function directoryEntries(
  entries: ReadonlyArray<RelayFileEntry>
): Array<DirectoryEntry> {
  return entries.map((entry) => ({
    ...entry,
    name: formatName(entry.path.replace(/\/$/u, "")),
  }))
}

function directoryEntrySortNumber(
  entry: DirectoryEntry,
  sortKey: Exclude<DirectorySortKey, "name">,
  sizes: Record<string, number>
) {
  const value =
    sortKey === "size" && entry.kind === "directory"
      ? sizes[entry.path]
      : entry[sortKey]
  return value ?? -1
}

function useSortedDirectoryEntries(
  entries: Array<DirectoryEntry>,
  fileIndex: FileTreeIndex,
  sizeBatches: Array<ReadonlyArray<string>>
) {
  const [sortKey, setSortKey] = React.useState<DirectorySortKey>("name")
  const [sortDirection, setSortDirection] =
    React.useState<DirectorySortDirection>("ascending")
  const sizes = useQueries({
    queries: sizeBatches.map((paths) => ({
      ...relayDirectorySizesQueryOptions(
        fileIndex.queryClient,
        fileIndex.relayId,
        fileIndex.instanceId,
        paths
      ),
      enabled: false,
      refetchInterval: false,
      notifyOnChangeProps: ["data"] as const,
      select: sortKey === "size" ? selectSizes : noSizes,
    })),
    combine: combineSizes,
  })
  const sortedEntries = React.useMemo(() => {
    const direction = sortDirection === "ascending" ? 1 : -1
    return [...entries].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1
      const comparison =
        sortKey === "name"
          ? left.name.localeCompare(right.name, undefined, {
              numeric: true,
              sensitivity: "base",
            })
          : directoryEntrySortNumber(left, sortKey, sizes) -
            directoryEntrySortNumber(right, sortKey, sizes)
      return comparison === 0
        ? left.name.localeCompare(right.name, undefined, { numeric: true })
        : comparison * direction
    })
  }, [entries, sizes, sortDirection, sortKey])

  const toggleSort = React.useCallback(
    (nextKey: DirectorySortKey) => {
      if (nextKey === sortKey) {
        setSortDirection((current) =>
          current === "ascending" ? "descending" : "ascending"
        )
        return
      }
      setSortKey(nextKey)
      setSortDirection(nextKey === "name" ? "ascending" : "descending")
    },
    [sortKey]
  )

  return { sortDirection, sortedEntries, sortKey, toggleSort }
}

function useBatchedDirectoryEntries(
  entries: Array<DirectoryEntry>,
  complete: boolean,
  loadMore: () => Promise<void>
) {
  const [visibleCount, setVisibleCount] = React.useState(
    directoryEntryBatchSize
  )
  const visibleEntries = React.useMemo(
    () => entries.slice(0, visibleCount),
    [entries, visibleCount]
  )
  const hasBufferedEntries = visibleCount < entries.length
  const hasMoreEntries = hasBufferedEntries || !complete
  const revealMore = React.useCallback(() => {
    const needsFetch = visibleCount >= entries.length
    setVisibleCount((current) => current + directoryEntryBatchSize)
    if (needsFetch) void loadMore()
  }, [entries.length, loadMore, visibleCount])
  return { hasBufferedEntries, hasMoreEntries, revealMore, visibleEntries }
}

function DirectorySortButton({
  direction,
  label,
  onClick,
  selected,
}: {
  direction: DirectorySortDirection
  label: string
  onClick: () => void
  selected: boolean
}) {
  return (
    <button
      type="button"
      className="flex h-full min-w-0 items-center gap-1 text-left hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:outline-none focus-visible:ring-inset"
      aria-label={`Sort by ${label}${selected ? `, currently ${direction}` : ""}`}
      onClick={onClick}
    >
      <span className="truncate">{label}</span>
      {selected ? (
        direction === "ascending" ? (
          <ChevronUp className="size-3" />
        ) : (
          <ChevronDown className="size-3" />
        )
      ) : (
        <ArrowDownUp className="size-3 opacity-45" />
      )}
    </button>
  )
}

export function RootDirectoryList({
  actions,
  enabled,
  fileIndex,
  loadError,
  onOpen,
  onRetry,
  retrying,
}: {
  actions: FileActionsController
  enabled: boolean
  fileIndex: FileTreeIndex
  loadError: string | null
  onOpen: (path: string) => void
  onRetry: () => void
  retrying: boolean
}) {
  const rootPath = useFileRootPath()
  const directory = useFileDirectory(fileIndex, "", enabled)
  const entries = React.useMemo(
    () => directoryEntries(directory.entries),
    [directory.entries]
  )
  const { sortDirection, sortedEntries, sortKey, toggleSort } =
    useSortedDirectoryEntries(entries, fileIndex, directory.sizeBatches)
  const loadMore = React.useCallback(
    () => fileIndex.loadMoreDirectory(""),
    [fileIndex]
  )
  const { hasBufferedEntries, hasMoreEntries, revealMore, visibleEntries } =
    useBatchedDirectoryEntries(sortedEntries, directory.complete, loadMore)
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const selectedPaths = React.useMemo(
    () =>
      entries.flatMap((entry) =>
        selected.has(entry.path) ? [entry.path] : []
      ),
    [entries, selected]
  )
  const allSelected =
    visibleEntries.length > 0 &&
    visibleEntries.every((entry) => selected.has(entry.path))

  function toggle(path: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  return (
    <div className="mt-5">
      <div className="mb-2 flex min-h-8 items-center gap-2 px-1">
        <Folder className="size-3.5 text-primary-ink" />
        <h2 className="type-technical-label text-muted-foreground">
          Root · {rootPath || "/"}
        </h2>
        {selectedPaths.length ? (
          <span className="type-code ml-auto text-muted-foreground">
            {selectedPaths.length} selected
          </span>
        ) : (
          <span className="ml-auto" />
        )}
        <FileActionsMenu
          surface="dropdown"
          controller={actions}
          paths={selectedPaths}
        />
      </div>
      <div className="overflow-hidden border border-border/75 bg-muted/[0.025]">
        <div className="type-technical-label grid h-9 grid-cols-[2.25rem_minmax(12rem,1fr)_7rem_11rem_2.5rem] items-center border-b border-border/75 bg-muted/10 px-2 text-muted-foreground">
          <label className="grid size-7 place-items-center">
            <input
              type="checkbox"
              className="size-3.5 accent-primary"
              aria-label="Select all root files"
              checked={allSelected}
              onChange={() =>
                setSelected(
                  allSelected
                    ? new Set()
                    : new Set(visibleEntries.map((entry) => entry.path))
                )
              }
            />
          </label>
          <DirectorySortButton
            label="Name"
            selected={sortKey === "name"}
            direction={sortDirection}
            onClick={() => toggleSort("name")}
          />
          <DirectorySortButton
            label="Size"
            selected={sortKey === "size"}
            direction={sortDirection}
            onClick={() => toggleSort("size")}
          />
          <DirectorySortButton
            label="Last modified"
            selected={sortKey === "modifiedAt"}
            direction={sortDirection}
            onClick={() => toggleSort("modifiedAt")}
          />
          <span />
        </div>
        {visibleEntries.map((entry) => (
          <FileActionsMenu
            surface="context"
            key={entry.path}
            controller={actions}
            directory={entry.kind === "directory"}
            label={`Actions for ${entry.name}`}
            paths={[entry.path]}
            onOpen={() => onOpen(entry.path)}
          >
            <div className="grid min-h-11 grid-cols-[2.25rem_minmax(12rem,1fr)_7rem_11rem_2.5rem] items-center border-b border-border/55 px-2 last:border-b-0 hover:bg-accent/30 has-checked:bg-primary/[0.07]">
              <label className="grid size-7 place-items-center">
                <input
                  type="checkbox"
                  className="size-3.5 accent-primary"
                  aria-label={`Select ${entry.name}`}
                  checked={selected.has(entry.path)}
                  onChange={() => toggle(entry.path)}
                />
              </label>
              <button
                type="button"
                className="flex min-w-0 items-center gap-2.5 self-stretch text-left text-sm font-medium focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:outline-none focus-visible:ring-inset"
                onClick={() => onOpen(entry.path)}
              >
                {entry.kind === "directory" ? (
                  <Folder className="size-4 shrink-0 text-primary-ink/80" />
                ) : (
                  <FileTypeIcon path={entry.path} />
                )}
                <span className="truncate">{entry.name}</span>
              </button>
              <FileSizeCell
                entry={entry}
                fileIndex={fileIndex}
                sizeBatches={directory.sizeBatches}
              />
              <FileModifiedAtTime modifiedAt={entry.modifiedAt} />
              <FileActionsMenu
                surface="dropdown"
                controller={actions}
                directory={entry.kind === "directory"}
                paths={[entry.path]}
                onOpen={() => onOpen(entry.path)}
              />
            </div>
          </FileActionsMenu>
        ))}
        {loadError ? (
          <div
            className="flex min-h-10 items-center justify-center gap-1.5 border-t border-destructive/30 bg-destructive/5 px-6 text-xs text-destructive light:bg-destructive/10"
            role="alert"
          >
            {retrying ? (
              <>
                <LoaderCircle className="size-3.5 animate-spin" />
                Retrying…
              </>
            ) : (
              <>
                <span>Loading failed.</span>
                <button
                  type="button"
                  className="font-medium underline underline-offset-2 hover:text-destructive/80 focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:outline-none"
                  onClick={onRetry}
                >
                  Retry
                </button>
              </>
            )}
          </div>
        ) : directory.loading && !hasBufferedEntries ? (
          <div className="flex min-h-10 items-center justify-center gap-2 border-t border-border/55 px-6 text-xs text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin text-primary-ink" />
            Loading more files
          </div>
        ) : hasMoreEntries ? (
          <button
            type="button"
            className="flex min-h-10 w-full items-center justify-center gap-2 border-t border-border/55 px-6 text-xs font-medium text-primary-ink transition-colors hover:bg-accent/30 focus-visible:bg-accent/40 focus-visible:outline-none"
            onClick={revealMore}
          >
            {directory.loading ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : null}
            Load more files
          </button>
        ) : null}
        {!loadError && directory.error ? (
          <div className="border-t border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive light:bg-destructive/10">
            {directory.error.message || "Could not load this directory"}
          </div>
        ) : null}
        {!entries.length && directory.complete ? (
          <div className="grid min-h-32 place-items-center px-6 text-center text-xs text-muted-foreground">
            {appVolumeFromFileRoot(fileIndex.instanceId)
              ? "This volume is empty."
              : appIdFromFileRoot(fileIndex.instanceId)
                ? "The App’s folder is empty."
                : "The server root is empty."}{" "}
            Drop files anywhere on this page to upload.
          </div>
        ) : null}
      </div>
    </div>
  )
}

function DirectoryViewContent({
  actions,
  canWrite,
  fileIndex,
  onOpen,
  onTreeExpand,
  onUploadFiles,
  path,
  treeCollapsed,
  uploading,
}: {
  actions: FileActionsController
  canWrite: boolean
  fileIndex: FileTreeIndex
  onOpen: (path: string) => void
  onTreeExpand: () => void
  onUploadFiles: UploadFiles
  path: string
  treeCollapsed: boolean
  uploading: boolean
}) {
  const rootPath = useFileRootPath()
  const directory = useFileDirectory(fileIndex, path)
  const entries = React.useMemo(
    () => directoryEntries(directory.entries),
    [directory.entries]
  )
  const { sortDirection, sortedEntries, sortKey, toggleSort } =
    useSortedDirectoryEntries(entries, fileIndex, directory.sizeBatches)
  const loadMore = React.useCallback(
    () => fileIndex.loadMoreDirectory(path),
    [fileIndex, path]
  )
  const { hasBufferedEntries, hasMoreEntries, revealMore, visibleEntries } =
    useBatchedDirectoryEntries(sortedEntries, directory.complete, loadMore)
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const sectionRef = React.useRef<HTMLElement>(null)
  const uploadInputRef = React.useRef<HTMLInputElement>(null)
  const folderUploadInputRef = React.useRef<HTMLInputElement>(null)
  const dropTarget = useFileDropTarget({
    directory: path,
    enabled: canWrite,
    onUploadFiles,
    ref: sectionRef,
  })
  const selectedPaths = React.useMemo(
    () =>
      entries.flatMap((entry) =>
        selected.has(entry.path) ? [entry.path] : []
      ),
    [entries, selected]
  )
  const allSelected =
    visibleEntries.length > 0 &&
    visibleEntries.every((entry) => selected.has(entry.path))

  function toggle(pathToToggle: string) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(pathToToggle)) next.delete(pathToToggle)
      else next.add(pathToToggle)
      return next
    })
  }

  function handleUploadInput(event: React.ChangeEvent<HTMLInputElement>) {
    const files = selectedUploadFiles(event.target.files ?? [])
    event.target.value = ""
    if (files.length) void onUploadFiles(files, path)
  }

  const parent = directoryPath(path.replace(/\/+$/u, ""))

  return (
    <section
      ref={sectionRef}
      className="group/drop relative flex min-h-[360px] min-w-0 flex-1 flex-col bg-card"
      {...dropTarget}
    >
      <FilePageContent
        path={path}
        reached={directory.settled}
        view="directory"
      />
      <FileDropOverlay directory={path} />
      <div className={fileEditorHeaderClassName}>
        {treeCollapsed ? <FileTreeRevealButton onClick={onTreeExpand} /> : null}
        <div className={fileEditorHeaderContentClassName}>
          <FileToolbarIdentity path={path} directory />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {selectedPaths.length ? (
              <span className="type-code mr-1 hidden text-muted-foreground sm:inline">
                {selectedPaths.length} selected
              </span>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!canWrite || uploading}
                >
                  {uploading ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <Upload />
                  )}
                  <span className="hidden sm:inline">Upload</span>
                  <ChevronDown className="hidden size-3 sm:block" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem
                  onSelect={() => uploadInputRef.current?.click()}
                >
                  <FilePlus /> Upload files
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => folderUploadInputRef.current?.click()}
                >
                  <FolderPlus /> Upload folder
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              className="hidden"
              aria-label={`Upload files to ${rootPath}/${path}`}
              onChange={handleUploadInput}
            />
            <input
              {...folderInputAttributes}
              ref={folderUploadInputRef}
              type="file"
              multiple
              className="hidden"
              aria-label={`Upload folder to ${rootPath}/${path}`}
              onChange={handleUploadInput}
            />
            <FileActionsMenu
              surface="dropdown"
              controller={actions}
              paths={selectedPaths}
            />
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-3 py-4 sm:px-5 lg:px-7">
        <div className="mx-auto w-full max-w-5xl overflow-hidden border border-border/75 bg-muted/[0.025]">
          <div className="type-technical-label grid h-9 grid-cols-[2.25rem_minmax(12rem,1fr)_7rem_11rem_2.5rem] items-center border-b border-border/75 bg-muted/10 px-2 text-muted-foreground">
            <label className="grid size-7 place-items-center">
              <input
                type="checkbox"
                className="size-3.5 accent-primary"
                aria-label="Select all files"
                checked={allSelected}
                onChange={() =>
                  setSelected(
                    allSelected
                      ? new Set()
                      : new Set(visibleEntries.map((entry) => entry.path))
                  )
                }
              />
            </label>
            <DirectorySortButton
              label="Name"
              selected={sortKey === "name"}
              direction={sortDirection}
              onClick={() => toggleSort("name")}
            />
            <DirectorySortButton
              label="Size"
              selected={sortKey === "size"}
              direction={sortDirection}
              onClick={() => toggleSort("size")}
            />
            <DirectorySortButton
              label="Last modified"
              selected={sortKey === "modifiedAt"}
              direction={sortDirection}
              onClick={() => toggleSort("modifiedAt")}
            />
            <span />
          </div>

          <button
            type="button"
            aria-label={`Go up to ${rootPath}/${parent}`}
            className="group/row grid min-h-11 w-full grid-cols-[2.25rem_minmax(12rem,1fr)_7rem_11rem_2.5rem] items-center border-b border-border/55 px-2 text-left transition-colors hover:bg-accent/30 focus-visible:bg-accent/40 focus-visible:outline-none"
            onClick={() => onOpen(parent)}
          >
            <span className="grid size-7 place-items-center text-muted-foreground">
              <ArrowUp className="size-4" />
            </span>
            <span className="flex min-w-0 items-center gap-2.5 text-sm font-medium">
              <Folder className="size-4 shrink-0 text-primary-ink/80" />
              <span className="truncate">...</span>
            </span>
            <span className="type-code text-muted-foreground">—</span>
            <span className="type-code text-muted-foreground">—</span>
            <span />
          </button>

          {visibleEntries.map((entry) => (
            <FileActionsMenu
              surface="context"
              key={entry.path}
              controller={actions}
              directory={entry.kind === "directory"}
              label={`Actions for ${entry.name}`}
              paths={[entry.path]}
              onOpen={() => onOpen(entry.path)}
            >
              <div className="group/row grid min-h-11 grid-cols-[2.25rem_minmax(12rem,1fr)_7rem_11rem_2.5rem] items-center border-b border-border/55 px-2 last:border-b-0 hover:bg-accent/30 has-checked:bg-primary/[0.07]">
                <label className="grid size-7 place-items-center">
                  <input
                    type="checkbox"
                    className="size-3.5 accent-primary"
                    aria-label={`Select ${entry.name}`}
                    checked={selected.has(entry.path)}
                    onChange={() => toggle(entry.path)}
                  />
                </label>
                <button
                  type="button"
                  className="flex min-w-0 items-center gap-2.5 self-stretch text-left text-sm font-medium focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:outline-none focus-visible:ring-inset"
                  onClick={() => onOpen(entry.path)}
                >
                  {entry.kind === "directory" ? (
                    <Folder className="size-4 shrink-0 text-primary-ink/80" />
                  ) : (
                    <FileTypeIcon path={entry.path} />
                  )}
                  <span className="truncate">{entry.name}</span>
                </button>
                <FileSizeCell
                  entry={entry}
                  fileIndex={fileIndex}
                  sizeBatches={directory.sizeBatches}
                />
                <FileModifiedAtTime modifiedAt={entry.modifiedAt} />
                <FileActionsMenu
                  surface="dropdown"
                  controller={actions}
                  directory={entry.kind === "directory"}
                  paths={[entry.path]}
                  onOpen={() => onOpen(entry.path)}
                />
              </div>
            </FileActionsMenu>
          ))}

          {directory.loading && !hasBufferedEntries ? (
            <div className="flex min-h-11 items-center justify-center gap-2 border-t border-border/55 px-6 text-xs text-muted-foreground">
              <LoaderCircle className="size-3.5 animate-spin text-primary-ink" />
              Loading more files
            </div>
          ) : hasMoreEntries ? (
            <button
              type="button"
              className="flex min-h-11 w-full items-center justify-center gap-2 border-t border-border/55 px-6 text-xs font-medium text-primary-ink transition-colors hover:bg-accent/30 focus-visible:bg-accent/40 focus-visible:outline-none"
              onClick={revealMore}
            >
              {directory.loading ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : null}
              Load more files
            </button>
          ) : null}

          {directory.error ? (
            <div className="border-t border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive light:bg-destructive/10">
              {directory.error.message || "Could not load this directory"}
            </div>
          ) : null}

          {!entries.length && directory.complete ? (
            <div className="grid min-h-40 place-items-center px-6 text-center">
              <div>
                <Folder className="mx-auto size-6 text-muted-foreground/60 light:text-muted-foreground/80" />
                <p className="mt-3 text-sm font-medium">
                  This directory is empty
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Drop files here or use Upload to add them.
                </p>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
}

export const DirectoryView = React.memo(DirectoryViewContent)

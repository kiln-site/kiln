import type { InfiniteData, QueryClient } from "@tanstack/react-query"

import type {
  BackupRun,
  BackupRunsPage,
  BackupRunsQuery,
} from "@/lib/backup-runs"
import { backupRunsInputFromQueryKey } from "@/lib/backup-runs"
import { rereadInfiniteList } from "@/lib/infinite-list"
import { backupRunsInfiniteQueryOptions } from "@/lib/query-options"

/** Reads a list again as far as it's loaded. */
export function rereadBackupRuns(
  queryClient: QueryClient,
  input: BackupRunsQuery,
  signal?: AbortSignal
): Promise<void> {
  return rereadInfiniteList(
    queryClient,
    backupRunsInfiniteQueryOptions(input),
    signal
  )
}

export async function rereadShownBackupRuns(
  queryClient: QueryClient,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted()
  const active = queryClient
    .getQueryCache()
    .findAll({ queryKey: ["backups", "runs"], type: "active" })
  await Promise.all(
    active.flatMap((query) => {
      const input = backupRunsInputFromQueryKey(query.queryKey)
      return input ? [rereadBackupRuns(queryClient, input, signal)] : []
    })
  )
}

export type BackupRunPatch =
  | { kind: "noop" }
  | { kind: "reread" }
  | {
      data: InfiniteData<BackupRunsPage, string | null>
      kind: "update"
    }

/** Puts one backup into a list as it is now, or takes it out. */
export function patchBackupRunsData(
  data: InfiniteData<BackupRunsPage, string | null> | undefined,
  backupId: string,
  replacement: BackupRun | null,
  { direction, sort }: Pick<BackupRunsQuery, "direction" | "sort">
): BackupRunPatch {
  if (!data || data.pages.length === 0) {
    return replacement ? { kind: "reread" } : { kind: "noop" }
  }
  const existing = findBackupRun(data.pages, backupId)
  if (!existing) {
    return replacement
      ? placeBackupRun(data, replacement, direction)
      : { kind: "noop" }
  }
  if (!replacement) {
    const pages = data.pages.map((page) => ({
      ...page,
      items: page.items.filter((backup) => backup.id !== backupId),
    }))
    const pageParams = [...data.pageParams]
    while (pages.length > 1 && pages.at(-1)?.items.length === 0) {
      pages.pop()
      pageParams.pop()
    }
    if (
      pages.every((page) => page.items.length === 0) &&
      pages.some((page) => page.nextCursor !== null)
    ) {
      return { kind: "reread" }
    }
    return { data: { pageParams, pages }, kind: "update" }
  }
  const orderChanged = existing.orderKey.value !== replacement.orderKey.value
  // One that's still running would move with every size it reports.
  const staysInPlace = sort === "size" && backupRunIsActive(replacement)
  if (orderChanged && !staysInPlace) {
    return placeBackupRun(data, replacement, direction)
  }
  return {
    data: {
      ...data,
      pages: data.pages.map((page) => ({
        ...page,
        items: page.items.map((backup) =>
          backup.id === replacement.id ? replacement : backup
        ),
      })),
    },
    kind: "update",
  }
}

// Where its order puts it among the rows that are loaded. A new one past them
// comes with the next page.
function placeBackupRun(
  data: InfiniteData<BackupRunsPage, string | null>,
  run: BackupRun,
  direction: BackupRunsQuery["direction"]
): BackupRunPatch {
  const pages = data.pages.map((page) => ({
    ...page,
    items: page.items.filter(({ id }) => id !== run.id),
  }))
  const comesFirst = (other: BackupRun) =>
    compareBackupRuns(run, other, direction) < 0
  const page = pages.find(({ items }) => items.some(comesFirst))
  if (page) page.items.splice(page.items.findIndex(comesFirst), 0, run)
  else if (pages.at(-1)?.nextCursor === null) pages.at(-1)?.items.push(run)
  // The next page starts after where the last row was, so it could miss this.
  else if (findBackupRun(data.pages, run.id)) return { kind: "reread" }
  return { data: { ...data, pages }, kind: "update" }
}

// As Hearth orders them: by value, those without one last either way, then ID.
function compareBackupRuns(
  { orderKey: left }: BackupRun,
  { orderKey: right }: BackupRun,
  direction: BackupRunsQuery["direction"]
): number {
  if (left.value !== right.value) {
    if (left.value === null) return 1
    if (right.value === null) return -1
  }
  const [first, second] =
    left.value === null || right.value === null || left.value === right.value
      ? [left.id, right.id]
      : [left.value, right.value]
  const ascending = first < second ? -1 : first > second ? 1 : 0
  return direction === "asc" ? ascending : -ascending
}

function findBackupRun(
  pages: ReadonlyArray<BackupRunsPage>,
  backupId: string
): BackupRun | null {
  for (const page of pages) {
    const backup = page.items.find((candidate) => candidate.id === backupId)
    if (backup) return backup
  }
  return null
}

function backupRunIsActive(backup: BackupRun): boolean {
  return (
    ["queued", "running", "deleting"].includes(backup.status) ||
    (backup.status === "available" &&
      ["queued", "running"].includes(backup.taskStatus)) ||
    backup.artifacts.some((artifact) =>
      ["queued", "running", "deleting"].includes(artifact.status)
    )
  )
}

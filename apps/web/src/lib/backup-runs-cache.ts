import type { InfiniteData, Query, QueryClient } from "@tanstack/react-query"

import type {
  BackupRun,
  BackupRunsPage,
  BackupRunsQuery,
} from "@/lib/backup-runs"
import { backupRunsInputFromQueryKey } from "@/lib/backup-runs"
import { rereadInfiniteList } from "@/lib/infinite-list"
import { backupRunsInfiniteQueryOptions } from "@/lib/query-options"

// Which refresh last asked for each backup in a list. An answer that arrives
// after a newer one, or after the whole list was read or marked stale, is out
// of date.
const pendingBackupRuns = new WeakMap<Query, Map<string, object>>()

/** Asks for these backups in a list; tells whether an answer is still current. */
export function expectBackupRuns(
  query: Query,
  backupIds: ReadonlyArray<string>
): (backupId: string) => boolean {
  const refresh = {}
  const pending = pendingBackupRuns.get(query) ?? new Map<string, object>()
  pendingBackupRuns.set(query, pending)
  for (const backupId of backupIds) pending.set(backupId, refresh)
  return (backupId) => pendingBackupRuns.get(query)?.get(backupId) === refresh
}

export function dropPendingBackupRuns(query: Query): void {
  pendingBackupRuns.delete(query)
}

/** Reads a list again as far as it's loaded. */
export function rereadBackupRuns(
  queryClient: QueryClient,
  input: BackupRunsQuery,
  signal?: AbortSignal
): Promise<void> {
  const options = backupRunsInfiniteQueryOptions(input)
  const query = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey: options.queryKey })
  if (query) dropPendingBackupRuns(query)
  return rereadInfiniteList(queryClient, options, signal)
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
  const last = data?.pages.at(-1)
  if (!data || !last) return { kind: replacement ? "reread" : "noop" }
  const existing = findBackupRun(data.pages, backupId)
  if (!existing && !replacement) return { kind: "noop" }

  if (
    existing &&
    replacement &&
    (existing.orderKey.value === replacement.orderKey.value ||
      // One that's still running would move with every size it reports.
      (sort === "size" && backupRunIsActive(replacement)))
  ) {
    const pages = data.pages.map((page) => ({
      ...page,
      // Its order stays the one it's placed by, so it moves once it finishes.
      items: page.items.map((run) =>
        run.id === backupId ? { ...replacement, orderKey: run.orderKey } : run
      ),
    }))
    return { data: { ...data, pages }, kind: "update" }
  }

  // The next page starts after the last row that's loaded. Without that row,
  // what belongs around it could be missed.
  if (last.nextCursor !== null && last.items.at(-1)?.id === backupId) {
    return { kind: "reread" }
  }
  const pages = data.pages.map((page) => ({
    ...page,
    items: page.items.filter(({ id }) => id !== backupId),
  }))
  if (replacement) {
    const comesFirst = (other: BackupRun) =>
      compareBackupRuns(replacement, other, direction) < 0
    const page = pages.find(({ items }) => items.some(comesFirst))
    if (page) {
      page.items.splice(page.items.findIndex(comesFirst), 0, replacement)
    } else if (last.nextCursor === null) {
      pages.at(-1)?.items.push(replacement)
    }
    // Past what's loaded, it comes with the next page.
  }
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

import {
  CancelledError,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query"

import { ensuringPromise, recoverPromise } from "@/effect/promise"
import type {
  BackupRun,
  BackupRunsPage,
  BackupRunsQuery,
} from "@/lib/backup-runs"
import { backupRunsInputFromQueryKey } from "@/lib/backup-runs"
import { backupRunsInfiniteQueryOptions } from "@/lib/query-options"

/**
 * Restarts a list at its first page. The list stays marked stale until this
 * read succeeds, so leaving the page or losing the connection can't pass old
 * rows off as current. It's a read of the query like any other, so what
 * changes the list meanwhile can wait for it.
 */
export async function resetBackupRunsToFirstPage(
  queryClient: QueryClient,
  input: BackupRunsQuery,
  signal?: AbortSignal
): Promise<void> {
  const options = backupRunsInfiniteQueryOptions(input)
  const list = { exact: true, queryKey: options.queryKey }
  const cancel = () => queryClient.cancelQueries(list)
  signal?.throwIfAborted()
  await cancel()
  await queryClient.invalidateQueries({ ...list, refetchType: "none" })
  signal?.throwIfAborted()
  signal?.addEventListener("abort", cancel, { once: true })
  await ensuringPromise(
    () =>
      recoverPromise(
        () =>
          queryClient.fetchInfiniteQuery({
            ...options,
            pages: 1,
            retry: false,
            staleTime: 0,
          }),
        (cause) => {
          // A newer reset took over, or nobody shows the list anymore.
          if (!(cause instanceof CancelledError)) throw cause
        }
      ),
    () => signal?.removeEventListener("abort", cancel)
  )
}

export async function resetActiveBackupRunsToFirstPage(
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
      return input
        ? [resetBackupRunsToFirstPage(queryClient, input, signal)]
        : []
    })
  )
}

export type BackupRunPatch =
  | { kind: "noop" }
  | { kind: "reset" }
  | {
      data: InfiniteData<BackupRunsPage, string | null>
      kind: "update"
    }

export function patchBackupRunsData(
  data: InfiniteData<BackupRunsPage, string | null> | undefined,
  backupId: string,
  replacement: BackupRun | null,
  sort: BackupRunsQuery["sort"]
): BackupRunPatch {
  if (!data || data.pages.length === 0) {
    return replacement ? { kind: "reset" } : { kind: "noop" }
  }
  const existing = findBackupRun(data.pages, backupId)
  if (!existing) {
    return replacement ? { kind: "reset" } : { kind: "noop" }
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
      return { kind: "reset" }
    }
    return { data: { pageParams, pages }, kind: "update" }
  }
  const orderChanged = existing.orderKey.value !== replacement.orderKey.value
  const canPatchChangedOrder = sort === "size" && backupRunIsActive(replacement)
  if (orderChanged && sort !== "createdAt" && !canPatchChangedOrder) {
    return { kind: "reset" }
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

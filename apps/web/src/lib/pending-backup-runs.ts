import type { Query, QueryClient, QueryKey } from "@tanstack/react-query"

// Which refresh last asked for each backup in a list. Its answer is out of date
// once a newer refresh asks for the same one, or the whole list is read.
const asked = new WeakMap<Query, Map<string, object>>()

/**
 * Asks for these backups in a list. What it returns takes one's answer, and
 * tells whether it's still current.
 */
export function askForBackupRuns(
  query: Query,
  backupIds: ReadonlyArray<string>
): (backupId: string) => boolean {
  const refresh = {}
  const pending = asked.get(query) ?? new Map<string, object>()
  asked.set(query, pending)
  for (const backupId of backupIds) pending.set(backupId, refresh)
  return (backupId) =>
    pending.get(backupId) === refresh && pending.delete(backupId)
}

/** A list is being read from its start, so what was asked before is older. */
export function outdateBackupRuns(
  queryClient: QueryClient,
  queryKey: QueryKey
): void {
  const query = queryClient.getQueryCache().find({ exact: true, queryKey })
  if (query) asked.get(query)?.clear()
}

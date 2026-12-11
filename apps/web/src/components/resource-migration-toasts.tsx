import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

import { dismissToast, showToast } from "@workspace/ui/components/sonner"

import { readDismissedIds, saveDismissedIds } from "@/lib/dismissed-ids"
import { formatBytes } from "@/lib/format-bytes"
import { resourceMigrationsQueryOptions } from "@/lib/resource-migration-queries"
import type { ResourceMigrationView } from "@/lib/resource-migrations.server"
import { cancelResourceMigration } from "@/server/resource-migrations"

// Copies whose toast someone closed stay closed across reloads; how each
// ended still arrives as a notification.
const dismissedStorageKey = "kiln.resourceMigrationToasts.dismissed"

/**
 * A progress toast for each of the person's game server copies while it
 * runs, which they can close or use to cancel it. One watched here to its
 * end turns into how it ended: a failure stays, with its reason, until it's
 * closed. How a copy ended also arrives as a notification, and a failure
 * stays on the copied resource's Info page, so a closed toast or tab misses
 * nothing.
 */
export const ResourceMigrationToasts = React.memo(
  function ResourceMigrationToasts() {
    const queryClient = useQueryClient()
    const { data } = useQuery(resourceMigrationsQueryOptions())
    const dismissed = React.useRef<Set<string> | null>(null)
    const shown = React.useRef(new Set<string>())
    const cancel = useMutation({
      mutationFn: (id: string) => cancelResourceMigration({ data: { id } }),
      onError: (error) =>
        showToast({
          message: "Couldn't cancel the copy",
          description: error.message,
          type: "error",
        }),
      onSettled: () =>
        queryClient.invalidateQueries({
          queryKey: resourceMigrationsQueryOptions().queryKey,
        }),
    })
    const cancelCopy = cancel.mutate

    React.useEffect(() => {
      if (!data) return
      dismissed.current ??= readDismissedIds(dismissedStorageKey)
      const closed = dismissed.current
      for (const migration of data) {
        const toastId = migrationToastId(migration.id)
        const running =
          migration.state === "running" || migration.state === "cancelling"
        if (!running || closed.has(migration.id)) {
          if (!shown.current.delete(migration.id)) continue
          if (running) dismissToast(toastId)
          else showEnded(toastId, migration)
          continue
        }
        shown.current.add(migration.id)
        showToast({
          action: migration.cancellable
            ? { label: "Cancel", onClick: () => cancelCopy(migration.id) }
            : undefined,
          description: migrationProgress(migration),
          dismissible: true,
          duration: Number.POSITIVE_INFINITY,
          id: toastId,
          message:
            migration.mode === "migrate"
              ? `Moving ${migration.source.name}`
              : `Duplicating ${migration.source.name}`,
          onDismiss: () => {
            closed.add(migration.id)
            shown.current.delete(migration.id)
            saveDismissedIds(dismissedStorageKey, closed)
          },
          type: "loading",
        })
      }
    }, [cancelCopy, data])

    return null
  }
)

// The toast of a copy that ended while it was shown, in its place.
function showEnded(toastId: string, migration: ResourceMigrationView) {
  const name = migration.source.name
  const moving = migration.mode === "migrate"
  switch (migration.state) {
    case "failed":
      // In the progress toast's place, which its Cancel mustn't outlive.
      showToast({
        action: undefined,
        description: migration.error ?? "It stopped for an unknown reason.",
        dismissible: true,
        duration: Number.POSITIVE_INFINITY,
        id: toastId,
        message: moving
          ? `Couldn't move ${name}`
          : `Couldn't duplicate ${name}`,
        type: "error",
      })
      return
    case "completed":
      showToast({
        action: undefined,
        description: undefined,
        duration: 6_000,
        id: toastId,
        message: moving ? `Moved ${name}` : `Duplicated ${name}`,
        type: "success",
      })
      return
    default:
      dismissToast(toastId)
  }
}

function migrationToastId(id: string) {
  return `resource-migration:${id}`
}

function migrationProgress(migration: ResourceMigrationView): string {
  if (migration.state === "cancelling") return "Cancelling and cleaning up…"
  switch (migration.step) {
    case "backup":
      return "Backing up first…"
    case "stop":
      return "Stopping the old one…"
    case "create":
    case "provision":
      return "Creating the copy…"
    case "copy": {
      // A copy of several parts says which one it's on.
      const part =
        migration.parts > 1
          ? ` · part ${migration.part} of ${migration.parts}`
          : ""
      if (!migration.totalBytes) return `Packing its data${part}…`
      const percent = Math.min(
        99,
        Math.floor((migration.receivedBytes / migration.totalBytes) * 100)
      )
      return `Copying its data${part} · ${percent}% of ${formatBytes(migration.totalBytes)}`
    }
    case "deploy":
      return "Starting it on the new Relay…"
    case "finish":
      return "Carrying over its settings…"
  }
}

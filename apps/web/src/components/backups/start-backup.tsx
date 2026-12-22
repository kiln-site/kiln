import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { CircleStop, ListPlus, LoaderCircle } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { showToast } from "@workspace/ui/components/sonner"

import { RelativeTime } from "@/components/relative-time"
import { backupOriginLabel } from "@/lib/backup-origin"
import { refreshChangedBackupRuns } from "@/lib/hearth-realtime"
import {
  cancelBackup,
  createBackupRun,
  getRunningBackups,
  type BackupRunRequest,
} from "@/server/backups"

type RunningBackup = Awaited<ReturnType<typeof getRunningBackups>>[number]
type StartedRun = Awaited<ReturnType<typeof createBackupRun>>

/** What to do about the same backups running already, once asked. */
type Choice = "after" | "replace"

interface Start {
  choice?: Choice
  request: BackupRunRequest
  running?: ReadonlyArray<RunningBackup>
}

/**
 * Starts the backups someone asked for. When the same one is already
 * running it asks first, with `dialog`: back up after that one, or cancel
 * it and start theirs in its place. One already waiting to start isn't
 * added again, which it says.
 */
export function useStartBackup({
  onStarted,
  targetName,
}: {
  onStarted: (backupIds: ReadonlyArray<string>) => void
  targetName: (backup: RunningBackup) => string
}) {
  const queryClient = useQueryClient()
  const [asking, setAsking] = React.useState<{
    request: BackupRunRequest
    running: ReadonlyArray<RunningBackup>
  } | null>(null)
  const start = useMutation({
    mutationFn: async ({ choice, request, running = [] }: Start) => {
      if (!choice) {
        const found = await getRunningBackups({ data: request })
        if (found.length > 0) return { ask: found }
      }
      const started = await createBackupRun({ data: request })
      if (choice !== "replace") return { started, uncancelled: 0 }
      // The one running is given up only for another its Relay has taken.
      // One that waits again, as after its Relay restarted, may be the very
      // one they were given.
      const given = new Set(started.backupIds)
      const replaced = running.filter(({ backupId }) => !given.has(backupId))
      if (!started.relayAccepted) {
        return { started, uncancelled: replaced.length }
      }
      const cancelled = await Promise.allSettled(
        replaced.map(({ backupId }) => cancelBackup({ data: { backupId } }))
      )
      let uncancelled = cancelled.filter(
        ({ status }) => status === "rejected"
      ).length
      if (uncancelled > 0) {
        // One that finished by itself couldn't be cancelled either.
        const ids = new Set(replaced.map(({ backupId }) => backupId))
        const [still] = await Promise.allSettled([
          getRunningBackups({ data: request }),
        ])
        if (still.status === "fulfilled") {
          uncancelled = still.value.filter(({ backupId }) =>
            ids.has(backupId)
          ).length
        }
      }
      return { started, uncancelled }
    },
    onSuccess: async (result, { request, running = [] }) => {
      if (result.ask) {
        setAsking({ request, running: result.ask })
        return
      }
      const { started, uncancelled } = result
      await refreshChangedBackupRuns(queryClient, [
        ...started.backupIds,
        ...running.map(({ backupId }) => backupId),
      ])
      showToast(startedToast(request.name, started, uncancelled))
      setAsking(null)
      onStarted(started.backupIds)
    },
  })
  return {
    dialog: asking ? (
      <RunningBackupDialog
        error={start.error?.message}
        pending={start.isPending ? start.variables.choice : undefined}
        running={asking.running}
        targetName={targetName}
        onChoose={(choice) => start.mutate({ choice, ...asking })}
        onClose={() => {
          start.reset()
          setAsking(null)
        }}
      />
    ) : null,
    // Shown where it was asked for: the dialog has its own.
    error: asking ? undefined : start.error?.message,
    pending: start.isPending,
    start: (request: BackupRunRequest) => start.mutate({ request }),
  }
}

function startedToast(
  name: string,
  { backupIds, relayAccepted, waiting }: StartedRun,
  uncancelled: number
): Parameters<typeof showToast>[0] {
  const [first] = waiting
  const uncancelledNote =
    uncancelled === 0
      ? []
      : [
          uncancelled === 1
            ? "The running backup couldn’t be cancelled, so yours starts after it."
            : `${uncancelled} running backups couldn’t be cancelled, so yours start after them.`,
        ]
  if (first && waiting.length === backupIds.length) {
    const one = waiting.length === 1
    return {
      message: one
        ? `“${first.name}” is already waiting to start`
        : "These backups are already waiting to start",
      description: [
        one
          ? "It’s the same backup, so no second one was added."
          : "They’re the same backups, so none were added again.",
        ...uncancelledNote,
      ].join(" "),
      type: uncancelled > 0 ? "warning" : "info",
    }
  }
  const notes = [
    ...uncancelledNote,
    ...(waiting.length > 0
      ? [
          `${waiting.length} of ${backupIds.length} were already waiting to start, so they weren’t added again.`,
        ]
      : []),
  ]
  return {
    message: relayAccepted
      ? `${name} queued`
      : `${name} saved and will resume when the Relay reconnects`,
    ...(notes.length > 0 ? { description: notes.join(" ") } : {}),
    type: relayAccepted && uncancelled === 0 ? "success" : "warning",
  }
}

function RunningBackupDialog({
  error,
  onChoose,
  onClose,
  pending,
  running,
  targetName,
}: {
  error: string | undefined
  onChoose: (choice: Choice) => void
  onClose: () => void
  /** The choice being carried out. */
  pending: Choice | undefined
  running: ReadonlyArray<RunningBackup>
  targetName: (backup: RunningBackup) => string
}) {
  const several = running.length > 1
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
    >
      {/* Over the form that asked for it, whose text would show through. */}
      <DialogContent className="bg-popover">
        <DialogHeader>
          <DialogTitle>
            {several
              ? `${running.length} of these are being backed up now`
              : `${targetName(running[0]!)} is being backed up now`}
          </DialogTitle>
          <DialogDescription>
            {several
              ? "Yours can start when they’re done, or you can cancel them and start yours now. A cancelled backup isn’t kept."
              : "Yours can start when it’s done, or you can cancel it and start yours now. A cancelled backup isn’t kept."}
          </DialogDescription>
        </DialogHeader>
        <ul className="max-h-60 divide-y divide-border/70 overflow-y-auto rounded-lg border border-border/70 bg-background/35">
          {running.map((backup) => (
            <li
              className="flex items-center justify-between gap-4 px-3 py-2.5"
              key={backup.backupId}
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{backup.name}</p>
                <p className="mt-0.5 truncate text-xs text-muted-foreground">
                  {several ? `${targetName(backup)} · ` : ""}
                  {backupOriginLabel(backup)}
                </p>
              </div>
              {backup.startedAt === null ? null : (
                <RelativeTime
                  className="shrink-0 text-xs text-muted-foreground"
                  timestamp={backup.startedAt}
                />
              )}
            </li>
          ))}
        </ul>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
        <DialogFooter>
          <Button
            disabled={pending !== undefined}
            type="button"
            variant="outline"
            onClick={() => onChoose("replace")}
          >
            {pending === "replace" ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <CircleStop />
            )}
            {several ? "Cancel them and start new" : "Cancel it and start new"}
          </Button>
          <Button
            autoFocus
            disabled={pending !== undefined}
            type="button"
            onClick={() => onChoose("after")}
          >
            {pending === "after" ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <ListPlus />
            )}
            {several ? "Back up after these" : "Back up after this one"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

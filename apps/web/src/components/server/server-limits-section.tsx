import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { resourceLimitsEqual, type ResourceLimits } from "@workspace/contracts"
import { RotateCw, TerminalSquare } from "lucide-react"

import { Button, buttonVariants } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import { InstanceContainerSection } from "@/components/instance-container-section"
import { StatusIndicator } from "@/components/status-indicator"
import { formatBytes } from "@/lib/format-bytes"
import { formatDiskLimit } from "@/lib/resource-limits"
import {
  instanceStartupQueryOptions,
  replaceRelaySnapshotInstance,
} from "@/lib/query-options"
import {
  selectInstanceLimitsState,
  type InstanceSettingsInstance,
} from "@/lib/relay-selectors"
import {
  invalidateRelaySnapshots,
  updateRelaySnapshots,
} from "@/lib/server-workspace"
import { useServerSnapshot } from "@/lib/use-server-workspace"
import {
  changeInstanceLimits,
  changeInstancePower,
} from "@/lib/instance-actions"

const PENDING_RESTART = {
  detail: "Restart this server to apply its saved limits.",
  label: "Pending restart",
  tone: "warning",
} as const

const PENDING_START = {
  detail: "The server takes its saved limits when it starts.",
  label: "Pending start",
  tone: "warning",
} as const

// A game server's container: what it is, its usage against the limits it
// runs under, and those limits, which open from the header. They are part
// of its container, so they save at once and it takes them when it next
// restarts, as its web routes do. A disk limit has to hold its files.
export function ServerContainerSection({
  canReadConsole,
  canRestart,
  editable,
  instance,
  relayConnected,
}: {
  canReadConsole: boolean
  canRestart: boolean
  editable: boolean
  instance: InstanceSettingsInstance
  relayConnected: boolean
}) {
  const { id, limits, pendingLimits, relayId } = instance
  const queryClient = useQueryClient()
  const selectState = React.useMemo(
    () => selectInstanceLimitsState(id, relayId),
    [id, relayId]
  )
  const { data: state } = useServerSnapshot(selectState)
  const running = state?.running ?? false
  const saved = pendingLimits ?? limits
  const groups = React.useMemo(
    () => [{ key: "server", limits: saved }],
    [saved]
  )
  const target = React.useMemo(
    () => ({ id, kind: "server" as const, relayId }),
    [id, relayId]
  )
  const usage = React.useMemo(
    () => ({ ...target, running }),
    [running, target]
  )
  const save = React.useCallback(
    async (next: Readonly<Record<string, ResourceLimits>>) => {
      const serverLimits = next.server
      if (!serverLimits) return
      await changeInstanceLimits(
        { id: id, kind: "server", relayId: relayId },
        { limits: serverLimits }
      )
      await queryClient.invalidateQueries({
        queryKey: instanceStartupQueryOptions(relayId, id).queryKey,
      })
    },
    [id, queryClient, relayId]
  )
  const restart = useMutation({
    mutationFn: () =>
      changeInstancePower(
        { id: id, kind: "server", relayId: relayId },
        "restart"
      ),
    onError: (error) => showToast({ message: error.message, type: "error" }),
    onSuccess: async ({ server }) => {
      updateRelaySnapshots(queryClient, (snapshot) =>
        replaceRelaySnapshotInstance(snapshot, server)
      )
      await invalidateRelaySnapshots(queryClient)
    },
  })
  // What's saved can match what's running, if a restart applied it and then
  // couldn't say so.
  const pending =
    pendingLimits !== undefined && !resourceLimitsEqual(pendingLimits, limits)
  const diskUsed = state?.diskUsedBytes ?? null
  return (
    <InstanceContainerSection
      name={instance.name}
      action={
        pending && running && canRestart && relayConnected ? (
          <Button
            className="border-amber-400/30 bg-amber-400/5 text-amber-200 hover:bg-amber-400/10 hover:text-amber-100 light:bg-amber-400/10 light:text-amber-800 light:hover:bg-amber-400/20 light:hover:text-amber-800"
            disabled={restart.isPending}
            size="sm"
            type="button"
            variant="outline"
            onClick={() => restart.mutate()}
          >
            <RotateCw className={restart.isPending ? "animate-spin" : ""} />
            {restart.isPending ? "Applying" : "Restart to apply"}
          </Button>
        ) : null
      }
      container={{ id: instance.containerId, name: instance.service }}
      // Older Relays don't report the server's folder.
      dataDirectory={instance.hostDirectory ?? null}
      disk={
        <span className="tabular-nums">
          {diskUsed === null
            ? formatDiskLimit(limits.diskBytes)
            : `${formatBytes(diskUsed)} used${
                limits.diskBytes === null
                  ? ""
                  : ` of ${formatBytes(limits.diskBytes)}`
              }`}
        </span>
      }
      limits={limits}
      limitsDialog={{
        disabledReason: relayConnected
          ? undefined
          : "Reconnect this server's Relay first",
        diskFloorBytes: state?.diskUsedBytes,
        editable,
        groups,
        hint: running
          ? "Limits save at once and apply the next time the server restarts."
          : "Limits save at once and apply when the server starts.",
        onSave: save,
        target,
      }}
      links={
        canReadConsole ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Link
                aria-label="Console"
                to="/server/$serverId/console"
                params={{ serverId: id }}
                className={cn(
                  buttonVariants({ size: "icon-sm", variant: "ghost" }),
                  "text-muted-foreground hover:text-foreground"
                )}
              >
                <TerminalSquare />
              </Link>
            </TooltipTrigger>
            <TooltipContent side="bottom">Console</TooltipContent>
          </Tooltip>
        ) : null
      }
      status={
        pending ? (
          <StatusIndicator status={running ? PENDING_RESTART : PENDING_START} />
        ) : null
      }
      usage={usage}
    />
  )
}

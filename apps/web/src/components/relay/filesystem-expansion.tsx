import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ExternalLink, HardDrive, LoaderCircle, Maximize2 } from "lucide-react"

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

import { relayHostAccessQueryOptions } from "@/components/relay/relay-host-access"
import { formatBytes } from "@/lib/format-bytes"
import { canAccessRelayPermission } from "@/lib/navigation-destinations"
import { accessCapabilitiesQueryOptions, queryKeys } from "@/lib/query-options"
import {
  expandRelayFilesystem,
  inspectRelayFilesystem,
} from "@/server/relay-host"

function DiskGuide() {
  return (
    <a
      href="https://kiln.site/docs/troubleshooting#disk-size-after-expansion"
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
    >
      Disk guide <ExternalLink className="size-3" />
    </a>
  )
}

// Only mounted when the node reports a significant gap.
export function FilesystemExpansion({
  relayId,
  relayName,
  partitionBytes,
}: {
  relayId: string
  relayName: string
  partitionBytes: number
}) {
  const [open, setOpen] = React.useState(false)
  const { data: capabilities } = useQuery(accessCapabilitiesQueryOptions())
  const allowed =
    !!capabilities &&
    canAccessRelayPermission(capabilities, relayId, "relay.terminal")
  const { data: access } = useQuery({
    ...relayHostAccessQueryOptions(relayId),
    enabled: allowed,
  })
  const canExpand = allowed && access?.terminal
  return (
    <div className="grid gap-2 text-xs">
      <p className="leading-relaxed text-muted-foreground">
        The filesystem is smaller than its{" "}
        <span className="text-foreground">
          {formatBytes(partitionBytes)} partition
        </span>
        .
      </p>
      <div className="flex flex-wrap items-center gap-3">
        {canExpand ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setOpen(true)}
          >
            <Maximize2 /> Expand filesystem
          </Button>
        ) : null}
        <DiskGuide />
      </div>
      {open && canExpand ? (
        <ExpansionDialog
          relayId={relayId}
          name={relayName}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}

function ExpansionDialog({
  relayId,
  name,
  onClose,
}: {
  relayId: string
  name: string
  onClose: () => void
}) {
  const client = useQueryClient()
  // A confirmation always starts with a fresh check, even on a quick reopen.
  const check = useQuery({
    queryKey: ["relay-filesystem", relayId],
    queryFn: () => inspectRelayFilesystem({ data: { relayId } }),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const expand = useMutation({
    mutationFn: (token: string) =>
      expandRelayFilesystem({ data: { relayId, token } }),
    retry: false,
    onSuccess: ({ totalBytes }) => {
      onClose()
      showToast({
        type: "success",
        message: `${name} filesystem expanded to ${formatBytes(totalBytes)}`,
      })
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: queryKeys.relay.nodeReadings })
    },
  })
  const plan = check.data
  const pending = expand.isPending
  const error = check.error ?? expand.error
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !pending) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>Expand filesystem on {name}?</DialogTitle>
          <DialogDescription>
            Kiln will grow the filesystem to fill its existing partition. Usable
            space will be slightly smaller than the partition.
          </DialogDescription>
        </DialogHeader>
        {check.isPending ? (
          <p
            role="status"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <LoaderCircle className="size-4 animate-spin" /> Checking the
            mounted filesystem…
          </p>
        ) : plan ? (
          <div className="grid gap-3 border p-3 text-sm">
            <div className="flex items-center gap-2">
              <HardDrive className="size-4 text-muted-foreground" />
              <span className="font-mono">{plan.device}</span>
              <span className="ml-auto text-muted-foreground">
                {plan.filesystem}
              </span>
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t pt-3 text-xs tabular-nums">
              <dt className="text-muted-foreground">Mounted at</dt>
              <dd className="text-right font-mono wrap-anywhere">
                {plan.mountPoint}
              </dd>
              <dt className="text-muted-foreground">Current filesystem</dt>
              <dd className="text-right">{formatBytes(plan.totalBytes)}</dd>
              <dt className="text-muted-foreground">Partition size</dt>
              <dd className="text-right">{formatBytes(plan.partitionBytes)}</dd>
            </dl>
          </div>
        ) : null}
        {error ? (
          <div
            role="alert"
            className="grid gap-2 text-sm wrap-anywhere text-destructive"
          >
            {error.message}
            <DiskGuide />
          </div>
        ) : plan ? (
          <p className="text-sm text-muted-foreground">
            This change can’t be undone in Kiln. Make sure you have a current
            backup.
          </p>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={onClose}
          >
            {error ? "Close" : "Cancel"}
          </Button>
          {plan && !error ? (
            <Button
              type="button"
              disabled={pending}
              onClick={() => expand.mutate(plan.token)}
            >
              {pending ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <Maximize2 />
              )}
              {pending ? "Expanding…" : "Expand filesystem"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

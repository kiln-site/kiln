import * as React from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import {
  EllipsisVertical,
  Megaphone,
  Pencil,
  Plus,
  Send,
  Trash2,
  Webhook,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { InfoRailCard } from "@/components/info-page"
import { RelativeTime } from "@/components/relative-time"
import {
  alertChannelLabels,
  type AlertChannelType,
  type AlertChannelView,
} from "@/lib/alert-channels"
import { alertChannelsQueryOptions } from "@/lib/query-options"
import { sendAlertChannelTest } from "@/server/alert-channels"

// Loaded as they're opened, so the page doesn't carry them.
const loadDialogs = () => import("@/components/alerts/alert-channel-dialogs")
const AddAlertChannelDialog = React.lazy(async () => ({
  default: (await loadDialogs()).AddAlertChannelDialog,
}))
const EditAlertChannelDialog = React.lazy(async () => ({
  default: (await loadDialogs()).EditAlertChannelDialog,
}))
const DeleteAlertChannelDialog = React.lazy(async () => ({
  default: (await loadDialogs()).DeleteAlertChannelDialog,
}))

type OpenDialog =
  | { kind: "add" }
  | { channel: AlertChannelView; kind: "delete" | "edit" }

export function AlertChannelIcon({
  className,
  type,
}: {
  className?: string
  type: AlertChannelType
}) {
  return type === "discord" ? (
    <span
      aria-hidden
      className={cn(
        "bg-current [mask-image:url(/icons/discord.svg)] [mask-size:contain] [mask-position:center] [mask-repeat:no-repeat]",
        className
      )}
    />
  ) : (
    <Webhook aria-hidden className={className} />
  )
}

/** Where alerts are sent for everyone who's there, such as a Discord channel. */
export const AlertChannelsCard = React.memo(function AlertChannelsCard() {
  const { data: channels, isError } = useQuery(alertChannelsQueryOptions())
  const [dialog, setDialog] = React.useState<OpenDialog | null>(null)
  const close = React.useCallback(() => setDialog(null), [])
  const add = (
    <Button
      size="xs"
      type="button"
      variant="outline"
      onClick={() => setDialog({ kind: "add" })}
      onFocus={() => void loadDialogs()}
      onPointerEnter={() => void loadDialogs()}
    >
      <Plus />
      Add channel
    </Button>
  )
  return (
    <InfoRailCard action={add} icon={<Megaphone />} title="Channels">
      {channels ? (
        channels.length ? (
          <ul className="-mx-3 divide-y divide-border/60">
            {channels.map((channel) => (
              <ChannelRow
                key={channel.id}
                channel={channel}
                onDialog={setDialog}
              />
            ))}
          </ul>
        ) : (
          <p className="py-3 text-xs leading-5 text-muted-foreground">
            Send alerts to a Discord channel or a webhook, for everyone there.
          </p>
        )
      ) : isError ? (
        <p className="py-3 text-xs text-muted-foreground">
          Could not load channels.
        </p>
      ) : (
        <Skeleton className="my-3 h-8" />
      )}
      <React.Suspense fallback={null}>
        {dialog?.kind === "add" ? (
          <AddAlertChannelDialog onClose={close} />
        ) : dialog?.kind === "edit" ? (
          <EditAlertChannelDialog channel={dialog.channel} onClose={close} />
        ) : dialog?.kind === "delete" ? (
          <DeleteAlertChannelDialog channel={dialog.channel} onClose={close} />
        ) : null}
      </React.Suspense>
    </InfoRailCard>
  )
})

const scopeNotes = { instance: "Instances", kiln: "Kiln" } as const

const ChannelRow = React.memo(function ChannelRow({
  channel,
  onDialog,
}: {
  channel: AlertChannelView
  onDialog: (dialog: OpenDialog) => void
}) {
  const { failure, id, lastSentAt, name, scope, type } = channel
  const { isPending, mutate: test } = useMutation({
    mutationFn: () => sendAlertChannelTest({ data: { id } }),
    onError: (error) => showToast({ message: error.message, type: "error" }),
    onSuccess: () =>
      showToast({ message: `Test sent to ${name}`, type: "success" }),
  })
  return (
    <li className="flex items-start gap-2.5 py-2.5 pr-1.5 pl-3">
      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
        <AlertChannelIcon className="size-4" type={type} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[0.8125rem] font-medium" title={name}>
          {name}
        </p>
        <p
          className={cn(
            "text-xs",
            failure
              ? "leading-4.5 text-destructive"
              : "truncate text-muted-foreground"
          )}
        >
          {failure ? (
            failure.message
          ) : (
            <>
              {alertChannelLabels[type]}
              {scope ? ` · ${scopeNotes[scope]} only` : null}
              {lastSentAt === null ? null : (
                <>
                  {" · Sent "}
                  <RelativeTime timestamp={lastSentAt} />
                </>
              )}
            </>
          )}
        </p>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={`Actions for ${name}`}
            className="text-muted-foreground"
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <EllipsisVertical />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          <DropdownMenuItem disabled={isPending} onSelect={() => test()}>
            <Send />
            Send test
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => onDialog({ channel, kind: "edit" })}
          >
            <Pencil />
            Edit
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => onDialog({ channel, kind: "delete" })}
          >
            <Trash2 />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
})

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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import { InfoRailCard } from "@/components/info-page"
import { RelativeTime } from "@/components/relative-time"
import {
  alertChannelLabels,
  alertChannelProblems,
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

// As tall as one channel, so nothing moves as they load.
const placeholderClassName =
  "flex h-14 items-center text-xs text-muted-foreground"

/** Where alerts are sent for everyone who's there, such as a Discord channel. */
export const AlertChannelsCard = React.memo(function AlertChannelsCard() {
  const { data, isError } = useQuery(alertChannelsQueryOptions())
  const channels = data?.channels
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
          <p className={placeholderClassName}>
            Send alerts to Discord or a webhook.
          </p>
        )
      ) : isError ? (
        <p className={placeholderClassName}>Could not load channels.</p>
      ) : (
        <div className={placeholderClassName}>
          <Skeleton className="h-8 w-full" />
        </div>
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

const scopeLabels = { instance: "Instances", kiln: "Kiln" } as const

/** Two lines whatever state it's in, so a failure never changes its height. */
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
    <li className="relative flex h-14 items-center gap-2.5 pr-1.5 pl-3 transition-colors hover:bg-muted/50 has-[>button:focus-visible]:bg-muted/50">
      {/* Covers the row; what else can be used sits above it. */}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            aria-label={`Open ${name}`}
            className="absolute inset-0 cursor-pointer focus-visible:outline-none"
            type="button"
            onClick={() => onDialog({ channel, kind: "edit" })}
            onPointerEnter={() => void loadDialogs()}
          />
        </TooltipTrigger>
        {failure ? (
          <TooltipContent className="max-w-72" side="top">
            {failure.message}
          </TooltipContent>
        ) : null}
      </Tooltip>
      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
        <AlertChannelIcon className="size-4" type={type} />
        <span className="sr-only">{alertChannelLabels[type]}</span>
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[0.8125rem] font-medium">{name}</p>
        {failure ? (
          <p className="truncate text-xs text-destructive">
            {alertChannelProblems[failure.problem]}
            {" · "}
            <RelativeTime className="relative" timestamp={failure.at} />
          </p>
        ) : (
          <p className="truncate text-xs text-muted-foreground">
            {scope ? scopeLabels[scope] : "All alerts"}
            {lastSentAt === null ? null : (
              <>
                {" · "}
                <RelativeTime className="relative" timestamp={lastSentAt} />
              </>
            )}
          </p>
        )}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={`Actions for ${name}`}
            className="relative text-muted-foreground"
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

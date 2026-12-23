import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Link2, LoaderCircle } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { AlertMentionsField } from "@/components/alerts/alert-mentions-field"
import { AlertChannelIcon } from "@/components/alerts/alert-channels-card"
import { ChoiceBar } from "@/components/alerts/choice-bar"
import { InfoSecretValue } from "@/components/info-page"
import { Field } from "@/components/network/fields"
import { ConfirmDialog } from "@/components/network/network-page"
import { RelativeTime } from "@/components/relative-time"
import {
  alertChannelProblems,
  readChannelUrl,
  type AlertChannelView,
} from "@/lib/alert-channels"
import type { AlertScope } from "@/lib/alerts"
import { notALoginField } from "@/lib/not-a-login-field"
import { queryKeys } from "@/lib/query-options"
import {
  connectAlertChannel,
  removeAlertChannel,
  saveAlertChannel,
} from "@/server/alert-channels"

// Both steps of adding one take the same room, so nothing moves between them.
const bodyClassName = "grid min-h-61 content-start gap-4"

// In a toast, so the dialog keeps its height.
const showFailure = (error: Error) =>
  showToast({ message: error.message, type: "error" })

function useChannelsChanged() {
  const queryClient = useQueryClient()
  return () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.alertChannels })
}

/** Adds a channel from the one address its service gives for it. */
export function AddAlertChannelDialog({ onClose }: { onClose: () => void }) {
  const changed = useChannelsChanged()
  const [url, setUrl] = React.useState("")
  const [name, setName] = React.useState("")
  const [scope, setScope] = React.useState<AlertScope | null>(null)
  const read = url.trim() ? readChannelUrl(url) : null
  const problem = read && "problem" in read ? read.problem : null
  const type = read && "type" in read ? read.type : null
  const add = useMutation({
    // Neither the address nor its secret is kept once this closes.
    gcTime: 0,
    mutationFn: () => connectAlertChannel({ data: { name, scope, url } }),
    onSuccess: async (added) => {
      await changed()
      if (added.signingSecret) return
      showToast({
        message: `${added.name} connected`,
        type: "success",
      })
      onClose()
    },
  })
  const pending = add.isPending
  if (add.data?.signingSecret)
    return (
      <SigningSecretDialog
        accepted={add.data.accepted}
        secret={add.data.signingSecret}
        onClose={onClose}
      />
    )
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add channel</DialogTitle>
          <DialogDescription>
            Everyone there sees alerts, whatever their Kiln access.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (type && !pending) add.mutate()
          }}
        >
          <div className={bodyClassName}>
            <div className="grid gap-1.5">
              <Field label="Webhook URL">
                <span className="relative">
                  <span className="pointer-events-none absolute inset-y-0 left-2.5 grid place-items-center text-muted-foreground">
                    {type ? (
                      <AlertChannelIcon className="size-4" type={type} />
                    ) : (
                      <Link2 aria-hidden className="size-4" />
                    )}
                  </span>
                  <Input
                    {...notALoginField}
                    autoFocus
                    aria-invalid={problem ? true : undefined}
                    className="pl-9 font-mono"
                    disabled={pending}
                    placeholder="https://discord.com/api/webhooks/…"
                    spellCheck={false}
                    value={url}
                    onChange={(event) => {
                      setUrl(event.currentTarget.value)
                      add.reset()
                    }}
                  />
                </span>
              </Field>
              {/* Two lines tall whatever it says. */}
              <p
                aria-live="polite"
                className={cn(
                  "line-clamp-2 min-h-9 text-xs leading-4.5 text-muted-foreground",
                  (problem || add.error) && "text-destructive"
                )}
              >
                {add.error?.message ??
                  problem ??
                  (type === "webhook" ? (
                    "Kiln posts JSON signed with Standard Webhooks."
                  ) : (
                    <DiscordSteps />
                  ))}
              </p>
            </div>
            <ChannelName
              disabled={pending}
              placeholder={
                type === "webhook" ? "Its hostname" : "Its name in Discord"
              }
              value={name}
              onChange={setName}
            />
            <ChannelScope
              disabled={pending}
              value={scope}
              onChange={setScope}
            />
          </div>
          <DialogFooter>
            <Button
              disabled={pending}
              type="button"
              variant="ghost"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button disabled={!type || pending} type="submit">
              {pending ? <LoaderCircle className="animate-spin" /> : null}
              Connect
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const discordSteps = [
  "Edit Channel",
  "Integrations",
  "Webhooks",
  "New Webhook",
  "Copy Webhook URL",
]

function DiscordSteps() {
  return (
    <>
      In Discord:{" "}
      {discordSteps.map((step, index) => (
        <React.Fragment key={step}>
          {index ? (
            <ChevronRight aria-hidden className="mx-0.5 inline size-3" />
          ) : null}
          <span className="text-foreground">{step}</span>
        </React.Fragment>
      ))}
    </>
  )
}

function SigningSecretDialog({
  accepted,
  onClose,
  secret,
}: {
  accepted: boolean
  onClose: () => void
  secret: string
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {accepted ? "Webhook connected" : "Webhook added"}
          </DialogTitle>
          <DialogDescription>
            Copy its signing secret now. It’s shown only once.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className={bodyClassName}>
            <div className="grid gap-1.5">
              <p className="type-label">Signing secret</p>
              <div className="flex h-9 min-w-0 items-center gap-1 border bg-background/45 pr-1.5 pl-3 [&>span:first-child]:flex-1">
                <InfoSecretValue
                  label="signing secret"
                  masked={"•".repeat(32)}
                  value={secret}
                />
              </div>
              <p className="text-xs leading-4.5 text-muted-foreground">
                {accepted
                  ? "Verify alerts with it, using any Standard Webhooks library."
                  : "The first message was refused. Set this secret there, then choose Send test."}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function EditAlertChannelDialog({
  channel,
  onClose,
}: {
  channel: AlertChannelView
  onClose: () => void
}) {
  const { failure } = channel
  const changed = useChannelsChanged()
  const [name, setName] = React.useState(channel.name)
  const [scope, setScope] = React.useState(channel.scope)
  const [mentions, setMentions] = React.useState(channel.mentions)
  const save = useMutation({
    mutationFn: () =>
      saveAlertChannel({ data: { id: channel.id, mentions, name, scope } }),
    onError: showFailure,
    onSuccess: async () => {
      await changed()
      onClose()
    },
  })
  const pending = save.isPending
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="truncate">{channel.name}</DialogTitle>
          <DialogDescription>
            To send alerts somewhere else, add another channel.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            if (name.trim() && !pending) save.mutate()
          }}
        >
          {failure ? (
            <div className="grid gap-0.5 border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs leading-4.5">
              <p className="font-medium text-destructive">
                {alertChannelProblems[failure.problem]}
                {" · "}
                <RelativeTime timestamp={failure.at} />
              </p>
              <p className="wrap-anywhere">{failure.message}</p>
            </div>
          ) : null}
          <ChannelName disabled={pending} value={name} onChange={setName} />
          <ChannelScope disabled={pending} value={scope} onChange={setScope} />
          {channel.type === "discord" ? (
            <AlertMentionsField
              disabled={pending}
              value={mentions}
              onChange={setMentions}
            />
          ) : null}
          <DialogFooter>
            <Button
              disabled={pending}
              type="button"
              variant="ghost"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button disabled={!name.trim() || pending} type="submit">
              {pending ? <LoaderCircle className="animate-spin" /> : null}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DeleteAlertChannelDialog({
  channel,
  onClose,
}: {
  channel: AlertChannelView
  onClose: () => void
}) {
  const changed = useChannelsChanged()
  const remove = useMutation({
    mutationFn: () => removeAlertChannel({ data: { id: channel.id } }),
    onError: showFailure,
    onSuccess: async () => {
      await changed()
      onClose()
    },
  })
  return (
    <ConfirmDialog
      action="Delete channel"
      error={null}
      pending={remove.isPending}
      title={`Delete ${channel.name}?`}
      onConfirm={() => remove.mutate()}
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose()
      }}
    >
      Alerts stop going there. Those already sent stay.
    </ConfirmDialog>
  )
}

function ChannelName({
  disabled,
  placeholder,
  value,
  onChange,
}: {
  disabled: boolean
  placeholder?: string
  value: string
  onChange: (name: string) => void
}) {
  return (
    <Field label="Name">
      <Input
        {...notALoginField}
        disabled={disabled}
        maxLength={100}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </Field>
  )
}

const scopeChoices = [
  { label: "All", value: null },
  { label: "Instances", value: "instance" },
  { label: "Kiln", value: "kiln" },
] as const

// Named as the Alerts page's own filter names them.
function ChannelScope({
  disabled,
  value,
  onChange,
}: {
  disabled: boolean
  value: AlertScope | null
  onChange: (scope: AlertScope | null) => void
}) {
  return (
    <div className="grid gap-1.5">
      <p className="type-label">Alerts</p>
      <ChoiceBar
        choices={scopeChoices}
        disabled={disabled}
        label="Alerts"
        value={value}
        onChange={onChange}
      />
    </div>
  )
}

import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { AtSign, ChevronDown, Plus, UserRound } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { ChoiceBar } from "@/components/alerts/choice-bar"
import {
  DrawerPopover,
  DrawerPopoverContent,
  DrawerPopoverTrigger,
} from "@/components/drawer-popover"
import {
  InstancePickerContent,
  type InstancePickerItem,
} from "@/components/instance-picker"
import { PickerCard } from "@/components/instance-picker-field"
import { Field } from "@/components/network/fields"
import {
  maxAlertMentions,
  readDiscordMention,
  type AlertMention,
  type AlertMentionIds,
} from "@/lib/alert-channels"
import type { AlertSeverity } from "@/lib/alerts"
import { notALoginField } from "@/lib/not-a-login-field"
import { alertChannelsQueryOptions, queryKeys } from "@/lib/query-options"
import { keepAlertMention, removeAlertMention } from "@/server/alert-channels"

const severities = [
  { dot: "bg-red-400", label: "Critical", severity: "critical" },
  { dot: "bg-amber-400", label: "Warning", severity: "warning" },
] as const satisfies ReadonlyArray<{
  dot: string
  label: string
  severity: AlertSeverity
}>

const kindLabels = { role: "Role", user: "User" } as const
const kindChoices = [
  { label: kindLabels.role, value: "role" },
  { label: kindLabels.user, value: "user" },
] as const

const noMentions: ReadonlyArray<AlertMention> = []

const mentionLabel = ({ id, kind, name }: AlertMention) =>
  name ? `@${name}` : `${kindLabels[kind]} …${id.slice(-4)}`

/** Whom a Discord channel mentions for critical alerts, and for warnings. */
export function AlertMentionsField({
  disabled,
  value,
  onChange,
}: {
  disabled: boolean
  value: AlertMentionIds
  onChange: (mentions: AlertMentionIds) => void
}) {
  const { data } = useQuery(alertChannelsQueryOptions())
  return (
    <div className="grid gap-1.5">
      <p className="type-label">Mentions</p>
      <div className="grid divide-y divide-border border bg-background/45">
        {severities.map(({ dot, label, severity }) => (
          <SeverityMentions
            key={severity}
            disabled={disabled}
            dot={dot}
            label={label}
            saved={data?.mentions ?? noMentions}
            value={value[severity]}
            onChange={(ids) => onChange({ ...value, [severity]: ids })}
          />
        ))}
      </div>
    </div>
  )
}

function SeverityMentions({
  disabled,
  dot,
  label,
  saved,
  value,
  onChange,
}: {
  disabled: boolean
  dot: string
  label: string
  saved: ReadonlyArray<AlertMention>
  value: ReadonlyArray<string>
  onChange: (ids: Array<string>) => void
}) {
  const [open, setOpen] = React.useState(false)
  const chosen = saved.filter(({ id }) => value.includes(id))
  return (
    <DrawerPopover open={open} onOpenChange={setOpen}>
      <DrawerPopoverTrigger asChild>
        <button
          className="flex h-9 min-w-0 cursor-pointer items-center gap-2 px-3 text-xs transition-colors hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
          disabled={disabled}
          type="button"
        >
          <span aria-hidden className={cn("size-1.5 rounded-full", dot)} />
          <span className="font-medium">{label}</span>
          <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">
            {chosen.length ? chosen.map(mentionLabel).join(", ") : "Nobody"}
          </span>
          <ChevronDown
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        </button>
      </DrawerPopoverTrigger>
      <DrawerPopoverContent
        align="end"
        // As tall whatever it shows, so nothing moves between its steps.
        className="h-72 w-80 overflow-hidden p-0"
        drawerClassName="min-h-[min(45dvh,24rem,var(--drawer-available-height,75dvh))]"
        title={`${label} mentions`}
      >
        <MentionChoices
          saved={saved}
          // One deleted meanwhile is no longer chosen.
          value={chosen.map(({ id }) => id)}
          onChange={onChange}
        />
      </DrawerPopoverContent>
    </DrawerPopover>
  )
}

/** One being named. A bare ID doesn't say whether it's a role's or a user's. */
type MentionDraft = Omit<AlertMention, "kind"> & {
  kind: AlertMention["kind"] | null
}

type MentionItem = InstancePickerItem<{ kind: "mention"; id: string }>

const actionItem = (key: string, name: string, meta: string): MentionItem => ({
  card: (
    <PickerCard
      icon={<Plus aria-hidden className="size-4 text-primary-ink" />}
      meta={meta}
      metaClassName="font-sans"
      name={name}
    />
  ),
  identity: { id: key, kind: "mention" },
  key,
  meta: "",
  name,
})

const pastePrompt = actionItem(
  "new",
  "Paste a Discord ID",
  "A role’s or a user’s"
)

function MentionChoices({
  saved,
  value,
  onChange,
}: {
  saved: ReadonlyArray<AlertMention>
  value: ReadonlyArray<string>
  onChange: (ids: Array<string>) => void
}) {
  const [editing, setEditing] = React.useState(false)
  /** The one whose details are open, saved or not. */
  const [details, setDetails] = React.useState<MentionDraft | null>(null)
  const full = value.length >= maxAlertMentions
  const add = (id: string) => {
    if (!full && !value.includes(id)) onChange([...value, id])
  }
  /** Chooses a saved one, or asks what a new one is called. */
  const take = (input: string) => {
    const read = readDiscordMention(input)
    if (!read) return false
    if (full && !editing && !value.includes(read.id)) {
      showToast({
        message: `Up to ${maxAlertMentions} mentions`,
        type: "error",
      })
      return true
    }
    const known = saved.find(({ id }) => id === read.id)
    if (known && !editing) add(known.id)
    else setDetails(known ?? { ...read, name: "" })
    return true
  }
  if (details)
    return (
      <MentionDetails
        mention={details}
        saved={saved.some(({ id }) => id === details.id)}
        onBack={() => setDetails(null)}
        onSaved={editing ? undefined : add}
      />
    )
  return (
    <div className="flex min-h-0 grow flex-col overflow-hidden">
      <InstancePickerContent<MentionItem>
        key={String(editing)}
        ariaLabel="Mentions"
        filterBar={false}
        filters="none"
        footer={
          saved.length ? (
            <div className="mt-auto flex shrink-0 justify-end border-t p-1.5">
              <Button
                size="xs"
                type="button"
                variant="ghost"
                onClick={() => setEditing(!editing)}
              >
                {editing ? "Done" : "Edit"}
              </Button>
            </div>
          ) : null
        }
        items={saved.map((mention) => {
          const { id, kind } = mention
          const checked = value.includes(id)
          const Icon = kind === "role" ? AtSign : UserRound
          return {
            card: (
              <PickerCard
                icon={
                  <Icon
                    aria-hidden
                    className={cn(
                      "size-4",
                      checked && !editing
                        ? "text-primary-ink"
                        : "text-muted-foreground"
                    )}
                  />
                }
                meta={kindLabels[kind]}
                metaClassName="font-sans"
                name={mentionLabel(mention)}
              />
            ),
            disabled: full && !checked && !editing,
            identity: { id, kind: "mention" },
            key: id,
            meta: kindLabels[kind],
            name: mentionLabel(mention),
            searchText: id,
          }
        })}
        multiple={!editing}
        searchItem={(search) => {
          const read = readDiscordMention(search)
          return !read || saved.some(({ id }) => id === read.id)
            ? null
            : actionItem("new", `Add ${read.id}`, "New mention")
        }}
        searchPlaceholder="Find, or paste an ID"
        {...(editing ? {} : { searchPrompt: pastePrompt })}
        selectedKeys={editing ? noKeys : new Set(value)}
        onSearchPaste={(event) => {
          if (take(event.clipboardData.getData("text"))) event.preventDefault()
        }}
        onSelect={({ key, name }) => {
          if (key === "new") take(name.replace("Add ", ""))
          else if (editing)
            setDetails(saved.find(({ id }) => id === key) ?? null)
          else if (value.includes(key))
            onChange(value.filter((id) => id !== key))
          else add(key)
        }}
      />
    </div>
  )
}

const noKeys: ReadonlySet<string> = new Set()

/** What a mention is, and what Kiln calls it. */
function MentionDetails({
  mention,
  saved,
  onBack,
  onSaved,
}: {
  mention: MentionDraft
  saved: boolean
  onBack: () => void
  onSaved: ((id: string) => void) | undefined
}) {
  const queryClient = useQueryClient()
  const [kind, setKind] = React.useState(mention.kind)
  const [name, setName] = React.useState(mention.name)
  const [deleting, setDeleting] = React.useState(false)
  const after = {
    onError: (error: Error) =>
      showToast({ message: error.message, type: "error" }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.alertChannels })
      onSaved?.(mention.id)
      onBack()
    },
  }
  const save = useMutation({
    mutationFn: (kind: AlertMention["kind"]) =>
      keepAlertMention({
        data: { id: mention.id, kind, name: name.trim().replace(/^@/u, "") },
      }),
    ...after,
  })
  const remove = useMutation({
    mutationFn: () => removeAlertMention({ data: { id: mention.id } }),
    ...after,
  })
  const pending = save.isPending || remove.isPending
  return (
    <form
      className="flex min-h-0 grow flex-col gap-3 overflow-y-auto p-4"
      method="post"
      onSubmit={(event) => {
        event.preventDefault()
        // React passes it on to the dialog's own form.
        event.stopPropagation()
        if (!pending && kind) save.mutate(kind)
      }}
    >
      <Field label="Name">
        <Input
          {...notALoginField}
          autoFocus
          disabled={pending}
          maxLength={50}
          placeholder={kind === "user" ? "Alex" : "On-call"}
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </Field>
      <ChoiceBar
        choices={kindChoices}
        disabled={pending}
        label="Kind"
        value={kind}
        onChange={setKind}
      />
      <p
        className={cn(
          "truncate text-xs text-muted-foreground",
          deleting && "text-destructive"
        )}
      >
        {deleting ? "Remove it from every channel?" : `ID ${mention.id}`}
      </p>
      <div className="mt-auto flex gap-2">
        {saved ? (
          <Button
            disabled={pending}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => (deleting ? remove.mutate() : setDeleting(true))}
          >
            {deleting ? "Delete everywhere" : "Delete"}
          </Button>
        ) : null}
        <Button
          className="ml-auto"
          disabled={pending}
          size="sm"
          type="button"
          variant="outline"
          onClick={onBack}
        >
          Cancel
        </Button>
        {deleting ? null : (
          <Button disabled={pending || !kind} size="sm" type="submit">
            Save
          </Button>
        )}
      </div>
    </form>
  )
}

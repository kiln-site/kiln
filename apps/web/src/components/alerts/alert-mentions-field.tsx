import * as React from "react"
import { ChevronDown, X } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { cn } from "@workspace/ui/lib/utils"

import { ChoiceBar } from "@/components/alerts/choice-bar"
import { Field } from "@/components/network/fields"
import {
  maxAlertMentions,
  readDiscordMention,
  type AlertMention,
  type AlertMentions,
} from "@/lib/alert-channels"
import type { AlertSeverity } from "@/lib/alerts"
import { notALoginField } from "@/lib/not-a-login-field"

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

const mentionLabel = ({ id, kind, name }: AlertMention) =>
  name ? `@${name}` : `${kindLabels[kind]} …${id.slice(-4)}`

/** Whom a Discord channel mentions for critical alerts, and for warnings. */
export function AlertMentionsField({
  disabled,
  value,
  onChange,
}: {
  disabled: boolean
  value: AlertMentions
  onChange: (mentions: AlertMentions) => void
}) {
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
            mentions={value[severity]}
            onChange={(mentions) =>
              onChange({ ...value, [severity]: mentions })
            }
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
  mentions,
  onChange,
}: {
  disabled: boolean
  dot: string
  label: string
  mentions: ReadonlyArray<AlertMention>
  onChange: (mentions: Array<AlertMention>) => void
}) {
  const [kind, setKind] = React.useState<AlertMention["kind"]>("role")
  const [id, setId] = React.useState("")
  const [name, setName] = React.useState("")
  const read = readDiscordMention(id)
  const full = mentions.length >= maxAlertMentions
  const add = () => {
    if (!read || full) return
    onChange([
      ...mentions.filter((mention) => mention.id !== read.id),
      { id: read.id, kind, name: name.trim().replace(/^@/u, "") },
    ])
    setId("")
    setName("")
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          className="group flex h-9 min-w-0 cursor-pointer items-center gap-2 px-3 text-xs transition-colors hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
          disabled={disabled}
          type="button"
        >
          <span aria-hidden className={cn("size-1.5 rounded-full", dot)} />
          <span className="font-medium">{label}</span>
          <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">
            {mentions.length ? mentions.map(mentionLabel).join(", ") : "Nobody"}
          </span>
          <ChevronDown
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={`Mentions for ${label.toLowerCase()} alerts`}
        className="grid gap-3"
        // An ID pasted here is meant, even without selecting Add.
        onInteractOutside={add}
      >
        {mentions.length ? (
          <ul className="-mx-1 grid max-h-40 overflow-y-auto">
            {mentions.map((mention) => (
              <li
                key={mention.id}
                className="flex h-8 min-w-0 items-center gap-2 pl-1 text-xs"
              >
                <span className="min-w-0 flex-1 truncate">
                  {mentionLabel(mention)}
                </span>
                {mention.name ? (
                  <span className="text-muted-foreground">
                    {kindLabels[mention.kind]}
                  </span>
                ) : null}
                <Button
                  aria-label={`Remove ${mentionLabel(mention)}`}
                  className="text-muted-foreground"
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                  onClick={() =>
                    onChange(mentions.filter(({ id }) => id !== mention.id))
                  }
                >
                  <X />
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className="grid gap-3"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            // React passes it on to the dialog's own form.
            event.stopPropagation()
            add()
          }}
        >
          <ChoiceBar
            choices={kindChoices}
            disabled={full}
            label="Mention a"
            value={kind}
            onChange={setKind}
          />
          <Field label={`${kindLabels[kind]} ID`}>
            <Input
              {...notALoginField}
              autoFocus
              aria-invalid={id.trim() && !read ? true : undefined}
              className="font-mono"
              disabled={full}
              inputMode="numeric"
              placeholder="123456789012345678"
              spellCheck={false}
              value={id}
              onChange={(event) => {
                const { value } = event.currentTarget
                setId(value)
                const pasted = readDiscordMention(value)?.kind
                if (pasted) setKind(pasted)
              }}
            />
          </Field>
          <p className="-mt-1.5 text-xs leading-4.5 text-muted-foreground">
            With Discord’s Developer Mode on, right-click the{" "}
            {kindLabels[kind].toLowerCase()} and copy its ID.
          </p>
          <div className="flex items-end gap-2">
            <Field className="flex-1" label="Name (optional)">
              <Input
                {...notALoginField}
                disabled={full}
                maxLength={50}
                placeholder={kind === "role" ? "On-call" : "Alex"}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </Field>
            <Button disabled={!read || full} type="submit">
              Add
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  )
}

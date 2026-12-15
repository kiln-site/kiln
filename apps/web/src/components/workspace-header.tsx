import { TagButton } from "@/components/tags"
import * as React from "react"
import { Effect } from "effect"
import { Check, Copy } from "lucide-react"

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { ToolbarSidebarTrigger } from "@/components/global-page-toolbar"
import { usePageMilestone } from "@/lib/page-timing"

// Shared header for instance workspaces (servers, databases, and later
// kinds). Each kind supplies its own identity line, center, and actions.
export function WorkspaceHeader({
  actions,
  center,
  identity,
}: {
  actions?: React.ReactNode
  center?: React.ReactNode
  identity: React.ReactNode
}) {
  return (
    <header className="@container/workspace-header shrink-0 border-b bg-background/90 backdrop-blur-xl">
      <div className="flex items-center gap-3 px-3 py-3 sm:px-5 lg:min-h-20 lg:py-2">
        <div className="flex min-w-0 flex-1 items-center gap-4">
          <ToolbarSidebarTrigger />
          <span className="h-8 w-px shrink-0 bg-border/80" aria-hidden="true" />
          {identity}
        </div>
        {center}
        {actions}
      </div>
    </header>
  )
}

export function WorkspaceIdentity({
  subject,
  children,
  error,
  name,
  statusConfirmed,
  title,
}: {
  subject?: React.ComponentProps<typeof TagButton>["subjects"][number]
  // The meta line under the name; separate items with WorkspaceMetaSeparator.
  children?: React.ReactNode
  error?: string | null
  name: string
  // Whether the instance's live status is known, for page timing.
  statusConfirmed?: boolean
  title: React.ReactNode
}) {
  usePageMilestone("identity", true)
  usePageMilestone("status", statusConfirmed === true)
  return (
    <div className="@container min-w-0 flex-1">
      <div className="flex items-center gap-1">
        <h1
          className="flex min-w-0 items-baseline gap-1.5 font-heading tracking-[-0.03em]"
          data-page-identity=""
          title={name}
        >
          <span className="min-w-0 truncate text-lg font-semibold text-foreground sm:text-xl">
            {name}
          </span>
          <span className="shrink-0 text-border">/</span>
          <span className="shrink-0 text-sm font-medium text-muted-foreground sm:text-base">
            {title}
          </span>
        </h1>
        {subject ? <TagButton compact subjects={[subject]} /> : null}
      </div>
      <div className="type-meta mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-muted-foreground">
        {children}
      </div>
      {error ? (
        <p className="type-meta mt-0.5 truncate text-destructive">{error}</p>
      ) : null}
    </div>
  )
}

export function WorkspaceMetaSeparator() {
  return <span className="text-border">/</span>
}

export function WorkspaceIdCopyButton({
  id,
  label,
}: {
  id: string
  // Lowercase noun, for example "server ID".
  label: string
}) {
  const { copied, copy } = useCopyFeedback(id)

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={`shrink-0 font-mono transition-colors ${copied ? "text-emerald-400" : "hover:text-foreground"}`}
          aria-label={`Copy ${label} ${id}`}
          onClick={() => void copy()}
        >
          {id}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {copied ? `${capitalize(label)} copied` : `Copy ${label}`}
      </TooltipContent>
    </Tooltip>
  )
}

export function WorkspaceCopyValueButton({
  label,
  value,
  tooltipClassName,
}: {
  // Lowercase noun, for example "server address".
  label: string
  value: string
  tooltipClassName?: string
}) {
  const { copied, copy } = useCopyFeedback(value)

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={`flex min-w-0 items-center gap-1 truncate font-mono transition-colors ${copied ? "text-emerald-400" : "text-primary-ink/75 hover:text-primary-ink"}`}
          aria-label={`Copy ${label} ${value}`}
          onClick={() => void copy()}
        >
          <span className="truncate">{value}</span>
          {copied ? (
            <Check className="size-3 shrink-0" />
          ) : (
            <Copy className="size-3 shrink-0 opacity-55" />
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6} className={tooltipClassName}>
        {copied
          ? `${label.charAt(0).toUpperCase()}${label.slice(1)} copied`
          : `Copy ${label}`}
      </TooltipContent>
    </Tooltip>
  )
}

// A link that copies on the first click and opens in a new tab on the next.
// Modifier and middle clicks open it at once, as any link would.
export function WorkspaceCopyLinkButton({
  href,
  label,
}: {
  href: string
  // Lowercase noun, for example "domain".
  label: string
}) {
  const { copied, copy, reset } = useCopyFeedback(href, 4_000)
  const [hovered, setHovered] = React.useState(false)

  return (
    // Radix closes the tooltip on click, so it stays open while armed.
    <Tooltip open={hovered || copied} onOpenChange={setHovered}>
      <TooltipTrigger asChild>
        <a
          className={`flex min-w-0 items-center gap-1 truncate font-mono transition-colors ${copied ? "text-emerald-400" : "text-primary-ink/75 hover:text-primary-ink"}`}
          href={href}
          rel="noreferrer"
          target="_blank"
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || copied) {
              reset()
              return
            }
            event.preventDefault()
            void copy()
          }}
          onPointerLeave={(event) => {
            // A touch lifts off as it taps, so only a mouse disarms on leave.
            if (event.pointerType === "mouse") reset()
          }}
        >
          <span className="truncate">{href}</span>
          {copied ? (
            <Check className="size-3 shrink-0" />
          ) : (
            <Copy className="size-3 shrink-0 opacity-55" />
          )}
        </a>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {copied ? "Click again to open" : `Copy ${label}`}
      </TooltipContent>
    </Tooltip>
  )
}

export function useCopyFeedback(value: string, durationMs = 1_800) {
  const [copied, setCopied] = React.useState(false)
  const resetTimer = React.useRef<number | null>(null)
  React.useEffect(
    () => () => {
      if (resetTimer.current) window.clearTimeout(resetTimer.current)
    },
    []
  )

  async function copy() {
    await copyToClipboard(value)
    setCopied(true)
    if (resetTimer.current) window.clearTimeout(resetTimer.current)
    resetTimer.current = window.setTimeout(() => setCopied(false), durationMs)
  }

  function reset() {
    if (resetTimer.current) window.clearTimeout(resetTimer.current)
    setCopied(false)
  }

  return { copied, copy, reset }
}

async function copyToClipboard(value: string) {
  await Effect.runPromise(
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(value),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch(() =>
        Effect.sync(() => {
          const textarea = document.createElement("textarea")
          textarea.value = value
          textarea.style.position = "fixed"
          textarea.style.opacity = "0"
          document.body.append(textarea)
          textarea.select()
          document.execCommand("copy")
          textarea.remove()
        })
      )
    )
  )
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

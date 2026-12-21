import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@workspace/ui/components/popover"
import {
  matchingReferences,
  referenceQuery,
  completionValue,
  type EnvironmentSuggestion,
} from "@/lib/environment-suggestions"
import * as React from "react"
import {
  appEnvironmentAssignment,
  appEnvironmentUnreadLine,
} from "@workspace/contracts/app-environment"
import { isContext, sourceReference } from "@workspace/contracts/instance-alias"
import {
  Copy,
  Check,
  ClipboardCopy,
  Pencil,
  CodeXml,
  Eye,
  EyeOff,
  List,
  Plus,
  Trash2,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { DeploymentSource } from "@/components/shared-values"
import type { Library } from "@/components/value-source"
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@workspace/ui/components/tooltip"
import { useCopyFeedback } from "@/components/workspace-header"
import { notALoginField } from "@/lib/not-a-login-field"

const ChangeVariable = React.lazy(async () => ({
  default: (await import("@/components/variables-page")).ChangeVariable,
}))

export function EnvironmentView({
  standard,
  change,
}: {
  standard: boolean
  change: (standard: boolean) => void
}) {
  return (
    <div
      role="group"
      aria-label="Environment view"
      className="flex items-center border border-border/80 bg-background/40 p-0.5"
    >
      {(
        [
          ["Standard", List],
          ["Developer", CodeXml],
        ] as const
      ).map(([name, Icon]) => (
        <Button
          key={name}
          type="button"
          size="sm"
          variant={standard === (name === "Standard") ? "secondary" : "ghost"}
          className="gap-1.5 text-muted-foreground active:not-aria-[haspopup]:translate-y-0 aria-pressed:text-foreground max-sm:size-7 max-sm:p-0"
          aria-label={name}
          aria-pressed={standard === (name === "Standard")}
          onClick={() => change(name === "Standard")}
        >
          <Icon />
          <span className="hidden sm:inline">{name}</span>
        </Button>
      ))}
    </div>
  )
}

const row =
  "grid min-w-0 items-center gap-x-3 px-3 sm:grid-cols-[minmax(10rem,29%)_minmax(0,1fr)] sm:px-4"
// Reserve the controls' space so hovering and keyboard focus never resize a cell.
const actions =
  "flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100 [@media(any-pointer:coarse)]:opacity-100"
const input =
  "h-8 min-w-0 border-transparent bg-transparent px-2 font-mono shadow-none hover:border-input focus-visible:border-input"

export function EnvironmentRows({
  app,
  data,
  isPending,
  draft,
  source,
  change,
  canManage,
  suggestions,
}: {
  app: { id: string; relayId: string }
  data: Library | undefined
  isPending: boolean
  draft: string
  source: (value: string, name: string) => string | undefined
  change: React.Dispatch<React.SetStateAction<string>>
  canManage: boolean
  suggestions: readonly EnvironmentSuggestion[]
}) {
  const sources = React.useMemo(
    () => new Map(data?.sources.map((s) => [s.id, s])),
    [data]
  )
  const links = React.useMemo(
    () =>
      new Map(
        data?.links.filter((l) => l.appId === app.id).map((l) => [l.name, l])
      ),
    [app.id, data]
  )
  const lines = draft.split("\n")
  const unread = appEnvironmentUnreadLine(draft)
  const panel = React.useRef<HTMLDivElement>(null)
  const replace = React.useCallback(
    (index: number, text?: string) => {
      change((current) => {
        const next = current.split("\n")
        if (text === undefined) next.splice(index, 1)
        else next[index] = text + (next[index]?.endsWith("\r") ? "\r" : "")
        return next.join("\n")
      })
    },
    [change]
  )
  function append() {
    let index = lines.length
    while (index && !lines[index - 1]?.trim()) index--
    lines.splice(index, draft === "" ? 1 : 0, "=")
    change(lines.join("\n"))
    requestAnimationFrame(() =>
      panel.current
        ?.querySelector<HTMLInputElement>('[data-line="' + index + '"]')
        ?.focus()
    )
  }
  return (
    <div
      ref={panel}
      className="h-full min-w-0 overflow-y-auto overscroll-contain"
    >
      <div
        className={
          row +
          " type-technical-label sticky top-0 z-10 hidden h-10 border-b bg-card text-muted-foreground sm:grid"
        }
      >
        <span className="px-2">Name</span>
        <span className="px-2">Value</span>
      </div>
      {lines.map((line, index) => {
        const split = line.indexOf("=")
        if (!line.trim() || line.trimStart().startsWith("#")) return null
        if (split < 0)
          return (
            <p
              key={index}
              className="type-meta border-b px-5 py-3 text-destructive"
            >
              Check line {index + 1} in Developer.
            </p>
          )
        const raw = line.replace(/\r$/u, "")
        const name = raw
          .slice(0, split)
          .trim()
          .replace(/^export\s+/u, "")
        const value = raw.slice(split + 1)
        const entry = appEnvironmentAssignment(line)
        const key = entry && source(entry.value, entry.name)
        const link = key ? links.get(key) : undefined
        return (
          <EnvironmentRow
            key={index}
            index={index}
            raw={raw}
            name={name}
            value={value}
            app={app}
            canManage={canManage}
            invalid={unread === index + 1}
            suggestions={suggestions}
            reference={key}
            link={link}
            loading={isPending}
            sources={sources}
            parsedValue={entry?.value}
            scopes={data?.scopes}
            replace={replace}
          />
        )
      })}
      {canManage ? (
        <div className="px-3 py-3 sm:px-5">
          <Button type="button" size="sm" variant="outline" onClick={append}>
            <Plus />
            Add Variable
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function IconAction({
  label,
  children,
  onClick,
  disabled,
  destructive = false,
}: {
  label: string
  children: React.ReactNode
  onClick: () => void
  disabled?: boolean
  destructive?: boolean
}) {
  return (
    <Tooltip delayDuration={350}>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          disabled={disabled}
          aria-label={label}
          onClick={onClick}
          className={
            "active:not-aria-[haspopup]:translate-y-0 " +
            (destructive
              ? "text-destructive hover:bg-destructive/10 hover:text-destructive"
              : "text-muted-foreground hover:text-foreground")
          }
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent sideOffset={6} className="z-[90]">
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

function CopyAction({
  label,
  text,
  line = false,
}: {
  label: string
  text: string
  line?: boolean
}) {
  const { copied, copy } = useCopyFeedback(text)
  return (
    <IconAction label={label} disabled={!text} onClick={() => void copy()}>
      {copied ? (
        <Check className="text-emerald-500" />
      ) : line ? (
        <ClipboardCopy />
      ) : (
        <Copy />
      )}
    </IconAction>
  )
}

const EnvironmentRow = React.memo(function EnvironmentRow({
  index,
  raw,
  name,
  value,
  app,
  canManage,
  invalid,
  suggestions,
  reference,
  link,
  loading,
  sources,
  parsedValue,
  scopes,
  replace,
}: {
  index: number
  raw: string
  name: string
  value: string
  app: { id: string; relayId: string }
  canManage: boolean
  invalid: boolean
  suggestions: readonly EnvironmentSuggestion[]
  reference: string | undefined
  link: Library["links"][number] | undefined
  loading: boolean
  sources: ReadonlyMap<string, Library["sources"][number]>
  parsedValue: string | undefined
  scopes: Library["scopes"] | undefined
  replace: (index: number, text?: string) => void
}) {
  const [editing, setEditing] = React.useState(false)
  const [editSaved, setEditSaved] = React.useState(false)
  const [revealed, setRevealed] = React.useState<string>()
  const focused = React.useRef(false)
  const field = React.useRef<HTMLInputElement>(null)
  const split = raw.indexOf("=")
  const ref = sourceReference(parsedValue)
  const context =
    ref && isContext(ref.key) ? { key: ref.key, field: ref.field } : undefined
  const sourceId =
    context?.key === "self"
      ? app.id
      : context?.key === "relay"
        ? app.relayId
        : link?.sourceId
  const source = sourceId ? sources.get(sourceId) : undefined
  const bound = !!link && link.name === name
  const scoped = bound && source?.scope?.kind === "app"
  const showSource = !editing && (context || (reference && (link || loading)))
  const expression = !!reference || !!ref
  function edit() {
    if (scoped) {
      setEditSaved(true)
      return
    }
    if (field.current) {
      field.current.focus({ preventScroll: true })
      field.current.select()
      return
    }
    focused.current = true
    setEditing(true)
  }
  React.useLayoutEffect(() => {
    if (editing && focused.current) {
      focused.current = false
      field.current?.focus({ preventScroll: true })
      field.current?.select()
    }
  }, [editing])
  const show = revealed === name
  return (
    <div
      className={
        row +
        " group/row min-h-12 border-b border-border/70 py-2 focus-within:bg-muted/15 hover:bg-muted/15 max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-0.5"
      }
    >
      <div className="flex min-w-0 items-center gap-1 sm:border-r sm:pr-2">
        <Input
          {...notALoginField}
          className={
            input +
            " read-only:hover:border-transparent read-only:hover:bg-transparent"
          }
          value={name}
          data-line={index}
          readOnly={!canManage || bound}
          placeholder="NAME"
          aria-label={"Variable name on line " + (index + 1)}
          aria-invalid={invalid}
          onChange={(e) =>
            replace(index, e.target.value.replace(/[=\s]/gu, "") + "=" + value)
          }
        />
        <span className={actions}>
          <CopyAction text={name} label="Copy name" />
        </span>
      </div>
      <div className="contents sm:flex sm:h-8 sm:min-w-0 sm:items-center sm:gap-0.5">
        {showSource ? (
          <DeploymentSource
            target={app}
            name={name}
            link={link}
            source={source}
            context={context}
            loading={loading}
            canManage={canManage}
            edit={edit}
            remove={() => replace(index)}
          />
        ) : (
          <EnvironmentValueInput
            name={name}
            value={value}
            visible={show || expression}
            canManage={canManage}
            suggestions={suggestions}
            field={field}
            onFocus={() => setEditing(true)}
            onBlur={() => setEditing(false)}
            onChange={(v) => replace(index, raw.slice(0, split + 1) + v)}
          />
        )}
        {!showSource && expression && !editing ? (
          <span className="type-meta hidden shrink-0 text-muted-foreground md:inline">
            Choose on save
          </span>
        ) : null}
        <RowActions
          name={name}
          value={value}
          raw={raw}
          expression={expression}
          canManage={canManage}
          scoped={scoped}
          show={show}
          edit={edit}
          toggle={() => setRevealed(show ? undefined : name)}
          remove={() => replace(index)}
        />
      </div>
      {editSaved && source && scopes ? (
        <React.Suspense fallback={null}>
          <ChangeVariable
            edit={{ action: "replace", source }}
            scopes={scopes}
            close={() => setEditSaved(false)}
          />
        </React.Suspense>
      ) : null}
    </div>
  )
})

function RowActions({
  name,
  value,
  raw,
  expression,
  canManage,
  scoped,
  show,
  edit,
  toggle,
  remove,
}: {
  name: string
  value: string
  raw: string
  expression: boolean
  canManage: boolean
  scoped: boolean
  show: boolean
  edit: () => void
  toggle: () => void
  remove: () => void
}) {
  return (
    <>
      <div
        className={
          actions + " max-sm:col-start-2 max-sm:row-start-2 max-sm:justify-end"
        }
      >
        {expression ? (
          canManage ? (
            <IconAction label={"Edit " + name} onClick={edit}>
              <Pencil />
            </IconAction>
          ) : null
        ) : (
          <IconAction
            label={(show ? "Hide " : "Reveal ") + name}
            onClick={toggle}
          >
            {show ? <EyeOff /> : <Eye />}
          </IconAction>
        )}
        <CopyAction
          label={expression ? "Copy reference" : "Copy value"}
          text={value}
        />
      </div>
      <div
        className={
          actions + " max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-end"
        }
      >
        <CopyAction label="Copy .env line" text={raw} line />
        {canManage ? (
          <IconAction
            label={"Remove " + name}
            destructive
            disabled={scoped}
            onClick={remove}
          >
            <Trash2 />
          </IconAction>
        ) : null}
      </div>
    </>
  )
}

function EnvironmentValueInput({
  field,
  onFocus,
  onBlur,
  name,
  value,
  visible,
  canManage,
  suggestions,
  onChange,
}: {
  name: string
  value: string
  field: React.RefObject<HTMLInputElement | null>
  onFocus: () => void
  onBlur: () => void
  visible: boolean
  canManage: boolean
  suggestions: readonly EnvironmentSuggestion[]
  onChange: (value: string) => void
}) {
  const list = React.useId()
  const [typing, setTyping] = React.useState(false)
  const [index, select] = React.useState(-1)
  const [fresh, setFresh] = React.useState(false)
  const reference = referenceQuery(value) !== undefined
  // Never use an existing concealed value to filter the visible choices.
  const query = visible || reference || fresh ? value : ""
  const matches =
    typing && canManage
      ? matchingReferences(suggestions, query, name).slice(0, 60)
      : []
  // Tab and Enter must not replace a literal just because the list is open.
  const active = matches[index] ? index : reference ? 0 : -1
  const open = matches.length > 0
  React.useLayoutEffect(() => {
    if (open)
      document
        .getElementById(list + "-" + Math.max(0, active))
        ?.scrollIntoView({ block: "nearest" })
  }, [list, active, open])
  function choose(key: string) {
    setTyping(false)
    const next = completionValue(key)
    onChange(next)
    field.current?.setSelectionRange(next.length, next.length)
  }
  return (
    <Popover open={open} onOpenChange={setTyping}>
      <PopoverAnchor asChild>
        <Input
          {...notALoginField}
          ref={field}
          onFocus={() => {
            onFocus()
            setFresh(!value)
            select(-1)
            setTyping(true)
          }}
          onClick={() => setTyping(true)}
          type={visible || reference ? "text" : "password"}
          className={input}
          aria-label={"Value for " + name}
          value={value}
          placeholder="Value or {{ variable }}"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? list : undefined}
          aria-activedescendant={
            open && active >= 0 ? list + "-" + active : undefined
          }
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (!open) {
              if (canManage && e.key === "ArrowDown") {
                e.preventDefault()
                select(0)
                setTyping(true)
              }
              return
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault()
              const next =
                e.key === "ArrowUp" ? Math.max(active, 0) - 1 : active + 1
              select((next + matches.length) % matches.length)
            } else if (
              active >= 0 &&
              !e.shiftKey &&
              (e.key === "Tab" || e.key === "Enter")
            ) {
              e.preventDefault()
              choose(matches[active]!.key)
            } else if (e.key === "Escape") {
              e.stopPropagation()
              e.preventDefault()
              setTyping(false)
            }
          }}
          onBlur={() => {
            setTyping(false)
            onBlur()
          }}
          readOnly={!canManage}
          onBeforeInput={(e) => {
            const { selectionStart, selectionEnd } = e.currentTarget
            if (selectionStart === 0 && selectionEnd === value.length)
              setFresh(true)
          }}
          onChange={(e) => {
            select(-1)
            if (!e.target.value || reference) setFresh(true)
            setTyping(true)
            onChange(e.target.value)
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="z-[80] max-h-[min(15rem,var(--radix-popover-content-available-height))] w-96 max-w-[85vw] overflow-y-auto p-1"
        onInteractOutside={(event) => {
          if (event.target === field.current) event.preventDefault()
        }}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <div id={list} role="listbox" aria-label="Variable suggestions">
          {matches.map(({ key, detail }, i) => (
            <button
              type="button"
              tabIndex={-1}
              key={key}
              id={list + "-" + i}
              role="option"
              aria-selected={i === active}
              className="type-control-sm flex h-8 w-full items-center justify-between gap-3 px-2 hover:bg-popover-accent aria-selected:bg-popover-accent"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(key)}
            >
              <code className="truncate">{key}</code>
              <span className="type-meta truncate text-muted-foreground">
                {detail}
              </span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@workspace/ui/components/popover"
import {
  matchingReferences,
  completionValue,
  type EnvironmentSuggestion,
} from "@/lib/environment-suggestions"
import * as React from "react"
import {
  isContext,
  sourceReference,
  appEnvironmentAssignment,
  appEnvironmentUnreadLine,
} from "@workspace/contracts"
import { CodeXml, Eye, EyeOff, List, Plus, Trash2 } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { DeploymentSource } from "@/components/shared-values"
import type { Library } from "@/components/value-source"
import { notALoginField } from "@/lib/not-a-login-field"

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
  "grid min-w-0 items-center gap-x-3 px-3 sm:grid-cols-[minmax(10rem,29%)_minmax(0,1fr)] sm:px-5"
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
  source: (value: string) => string | undefined
  change: (draft: string) => void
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
  function replace(index: number, text?: string) {
    const next = lines.slice()
    if (text === undefined) next.splice(index, 1)
    else next[index] = text + (lines[index]?.endsWith("\r") ? "\r" : "")
    change(next.join("\n"))
  }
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
        <span className="px-2">Value or source</span>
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
        const key = entry && source(entry.value)
        const link = key ? links.get(key) : undefined
        const bound = (!!link || isPending) && key === name
        return (
          <div
            key={index}
            className={
              row + " min-h-16 border-b border-border/70 py-2 hover:bg-muted/15"
            }
          >
            {bound ? (
              <code className="type-control-sm truncate px-2">{name}</code>
            ) : (
              <Input
                {...notALoginField}
                className={input}
                value={name}
                data-line={index}
                readOnly={!canManage}
                placeholder="NAME"
                aria-label={"Variable name on line " + (index + 1)}
                aria-invalid={unread === index + 1}
                onChange={(e) =>
                  replace(
                    index,
                    e.target.value.replace(/[=\s]/gu, "") + "=" + value
                  )
                }
              />
            )}
            {key && (link || isPending) ? (
              <div className="flex min-w-0 items-center gap-1">
                <DeploymentSource
                  target={app}
                  name={name}
                  link={link}
                  source={link ? sources.get(link.sourceId) : undefined}
                  loading={isPending}
                  canManage={canManage}
                />
                {!bound && canManage ? (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={"Remove " + name}
                    onClick={() => replace(index)}
                  >
                    <Trash2 />
                  </Button>
                ) : null}
              </div>
            ) : (
              <Literal
                key={line.slice(0, split)}
                name={name}
                value={value}
                canManage={canManage}
                suggestions={suggestions}
                reference={key}
                onChange={(v) => replace(index, raw.slice(0, split + 1) + v)}
                remove={() => replace(index)}
              />
            )}
          </div>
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

function Literal({
  name,
  value,
  canManage,
  suggestions,
  reference,
  onChange,
  remove,
}: {
  name: string
  value: string
  canManage: boolean
  suggestions: readonly EnvironmentSuggestion[]
  reference: string | undefined
  onChange: (text: string) => void
  remove: () => void
}) {
  const ref = sourceReference(value)
  const [shown, setShown] = React.useState(false)
  return (
    <div className="flex min-w-0 items-center gap-1">
      <EnvironmentValueInput
        name={name}
        value={value}
        visible={shown || !!reference || !!ref}
        canManage={canManage}
        suggestions={suggestions}
        onChange={onChange}
      />
      {reference || ref ? (
        <span className="type-meta shrink-0 text-muted-foreground">
          {ref && isContext(ref.key) ? "On deploy" : "Needs source"}
        </span>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="active:not-aria-[haspopup]:translate-y-0"
          aria-label={(shown ? "Hide " : "Reveal ") + name}
          aria-pressed={shown}
          onClick={() => setShown(!shown)}
        >
          {shown ? <EyeOff /> : <Eye />}
        </Button>
      )}
      {canManage ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={"Remove " + name}
          onClick={remove}
        >
          <Trash2 />
        </Button>
      ) : null}
    </div>
  )
}

function EnvironmentValueInput({
  name,
  value,
  visible,
  canManage,
  suggestions,
  onChange,
}: {
  name: string
  value: string
  visible: boolean
  canManage: boolean
  suggestions: readonly EnvironmentSuggestion[]
  onChange: (value: string) => void
}) {
  const list = React.useId()
  const [typing, setTyping] = React.useState(false)
  const [index, select] = React.useState(0)
  const matches = typing
    ? matchingReferences(suggestions, value).slice(0, 60)
    : []
  const active = matches[index] ? index : 0
  const open = matches.length > 0
  React.useLayoutEffect(() => {
    if (open)
      document
        .getElementById(list + "-" + active)
        ?.scrollIntoView({ block: "nearest" })
  }, [list, active, open])
  function choose(key: string) {
    setTyping(false)
    onChange(completionValue(key))
  }
  return (
    <Popover open={open} onOpenChange={setTyping}>
      <PopoverAnchor asChild>
        <Input
          {...notALoginField}
          type={visible || open ? "text" : "password"}
          className={input}
          aria-label={"Value for " + name}
          value={value}
          placeholder="Value or {{ variable }}"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? list : undefined}
          aria-activedescendant={open ? list + "-" + active : undefined}
          onKeyDown={(e) => {
            if (!open || e.nativeEvent.isComposing) return
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault()
              select(
                (active + (e.key === "ArrowUp" ? -1 : 1) + matches.length) %
                  matches.length
              )
            } else if (e.key === "Tab" || e.key === "Enter") {
              e.preventDefault()
              choose(matches[active]!.key)
            } else if (e.key === "Escape") {
              e.stopPropagation()
              e.preventDefault()
              setTyping(false)
            }
          }}
          onBlur={() => setTyping(false)}
          readOnly={!canManage}
          onChange={(e) => {
            select(0)
            setTyping(true)
            onChange(e.target.value)
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="z-[80] max-h-60 w-96 max-w-[85vw] overflow-y-auto p-1"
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

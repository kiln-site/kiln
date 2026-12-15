import * as React from "react"

import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@workspace/ui/components/popover"
import { Switch } from "@workspace/ui/components/switch"
import { cn } from "@workspace/ui/lib/utils"

import { DomainKindIcon, TunnelKindIcon } from "@/components/instance-kind-icon"
import { notALoginField } from "@/lib/not-a-login-field"

// The fields the Add Route dialog's forms are made of.

export function Field({
  children,
  className,
  label,
}: {
  children: React.ReactNode
  className?: string
  label: string
}) {
  return (
    <label
      className={cn("type-label grid min-w-0 content-start gap-1.5", className)}
    >
      {label}
      {children}
    </label>
  )
}

export function Toggle({
  checked,
  disabled = false,
  label,
  title,
  onCheckedChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  /** Why it's off, when it is. */
  title?: string
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <label
      className={cn(
        "flex h-8 min-w-0 items-center gap-2.5",
        disabled && "opacity-50"
      )}
      title={title}
    >
      <Switch
        aria-label={label}
        checked={checked && !disabled}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
      <span className="type-label truncate">{label}</span>
    </label>
  )
}

/** Digits alone, as a port is typed. */
export function digits(value: string): string {
  return value.replace(/\D/gu, "").slice(0, 5)
}

export function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535
}

/** A port number, typed. */
export function PortInput({
  disabled,
  placeholder,
  readOnly,
  value,
  onBlur,
  onChange,
}: {
  disabled?: boolean
  placeholder?: string
  readOnly?: boolean
  value: string
  onBlur?: () => void
  onChange?: (value: string) => void
}) {
  return (
    <Input
      {...notALoginField}
      className="h-12 font-mono"
      disabled={disabled}
      inputMode="numeric"
      placeholder={placeholder}
      readOnly={readOnly}
      value={value}
      onBlur={onBlur}
      onChange={(event) => onChange?.(digits(event.target.value))}
    />
  )
}

/** A pasted URL, down to its hostname. */
export function normalizeHostname(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//u, "")
    .replace(/[/?#].*$/u, "")
    .replace(/\.$/u, "")
}

/** A name the domain field offers, finishing what's typed. */
interface DomainSuggestion {
  hostname: string
  /** Whose it would be: a tunnel's name, or who keeps its DNS. */
  note: string
  tunnel: boolean
}

/** A domain names can be offered under. */
export interface DomainSuffix {
  /** What's offered before anything is typed; none to offer nothing then. */
  empty: string | null
  note: string
  suffix: string
  tunnel: boolean
}

/**
 * The names what's typed could become, under each domain on offer. Past the
 * first dot, only a domain still being typed is finished.
 */
export function completeDomain(
  typed: string,
  suffixes: ReadonlyArray<DomainSuffix>
): Array<DomainSuggestion> {
  const host = normalizeHostname(typed)
  const dot = host.indexOf(".")
  const head = dot === -1 ? host : host.slice(0, dot)
  const rest = dot === -1 ? "" : host.slice(dot + 1)
  if (host && !/^[a-z0-9-]+$/u.test(head)) return []
  const suggestions: Array<DomainSuggestion> = []
  for (const { empty, note, suffix, tunnel } of suffixes) {
    let hostname: string | null
    if (!host) hostname = empty
    else if (dot !== -1 && (!suffix.startsWith(rest) || suffix === rest))
      hostname = null
    else hostname = `${head}.${suffix}`
    if (hostname && !suggestions.some((other) => other.hostname === hostname))
      suggestions.push({ hostname, note, tunnel })
  }
  return suggestions.slice(0, 6)
}

/**
 * A route's name, typed freely. Beneath it are the names what's typed could
 * become, and at its end the tunnel a name is in.
 */
export const DomainField = React.memo(function DomainField({
  autoFocus = false,
  badge = null,
  disabled = false,
  label,
  placeholder,
  suggestions,
  value,
  onChange,
}: {
  autoFocus?: boolean
  /** The tunnel the name typed is in. */
  badge?: string | null
  disabled?: boolean
  label: string
  placeholder: string
  suggestions: ReadonlyArray<DomainSuggestion>
  value: string
  onChange: (value: string) => void
}) {
  const id = React.useId()
  const listId = `${id}-suggestions`
  const anchor = React.useRef<HTMLDivElement>(null)
  const [open, setOpen] = React.useState(false)
  const [active, setActive] = React.useState(-1)
  const shown = open && suggestions.length > 0

  const choose = (suggestion: DomainSuggestion) => {
    onChange(suggestion.hostname)
    setOpen(false)
    setActive(-1)
  }

  return (
    <div className="min-w-0">
      <label className="type-label mb-1.5 block" htmlFor={id}>
        {label}
      </label>
      <Popover open={shown} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div ref={anchor} className="relative">
            <Input
              aria-activedescendant={
                shown && active >= 0 ? `${listId}-${active}` : undefined
              }
              aria-autocomplete="list"
              aria-controls={shown ? listId : undefined}
              aria-expanded={shown}
              autoCapitalize="none"
              {...notALoginField}
              autoCorrect="off"
              autoFocus={autoFocus}
              className={cn("h-12 font-mono", badge && "pr-28")}
              disabled={disabled}
              id={id}
              placeholder={placeholder}
              role="combobox"
              spellCheck={false}
              value={value}
              onBlur={() => setOpen(false)}
              onChange={(event) => {
                onChange(event.target.value)
                setOpen(true)
                setActive(-1)
              }}
              onFocus={() => setOpen(true)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  if (suggestions.length === 0) return
                  event.preventDefault()
                  setOpen(true)
                  const step = event.key === "ArrowDown" ? 1 : -1
                  setActive(
                    (current) =>
                      (current +
                        step +
                        suggestions.length +
                        (current < 0 && step < 0 ? 1 : 0)) %
                      suggestions.length
                  )
                  return
                }
                if (!shown) return
                const suggestion = suggestions[active]
                if (event.key === "Enter" && suggestion) {
                  event.preventDefault()
                  choose(suggestion)
                } else if (event.key === "Escape") {
                  // Closes the list, not the dialog.
                  event.stopPropagation()
                  setOpen(false)
                }
              }}
              onMouseDown={() => setOpen(true)}
            />
            {badge ? (
              <span className="type-meta pointer-events-none absolute inset-y-0 right-3 flex max-w-24 items-center gap-1.5 text-muted-foreground">
                <TunnelKindIcon className="size-3.5 shrink-0" />
                <span className="truncate">{badge}</span>
              </span>
            ) : null}
          </div>
        </PopoverAnchor>
        <PopoverContent
          align="start"
          className="z-[70] w-(--radix-popover-trigger-width) p-1"
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            // A click in the field keeps its list.
            if (
              event.target instanceof Node &&
              anchor.current?.contains(event.target)
            )
              event.preventDefault()
          }}
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <ul aria-label={`${label} suggestions`} id={listId} role="listbox">
            {suggestions.map((suggestion, index) => (
              <li
                key={suggestion.hostname}
                aria-selected={index === active}
                className={cn(
                  "flex h-8 cursor-default items-center gap-2.5 rounded-md px-2 text-sm",
                  index === active && "bg-accent text-accent-foreground"
                )}
                id={`${listId}-${index}`}
                role="option"
                onClick={() => choose(suggestion)}
                // The field keeps the focus, so choosing doesn't blur it.
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
              >
                <span className="grid size-4 shrink-0 place-items-center [&_svg]:size-3.5">
                  {suggestion.tunnel ? <TunnelKindIcon /> : <DomainKindIcon />}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]">
                  {suggestion.hostname}
                </span>
                <span className="type-meta shrink-0 text-muted-foreground">
                  {suggestion.note}
                </span>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  )
})

import type { ComponentType, ReactNode } from "react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { cn } from "@workspace/ui/lib/utils"

/** The shared frame for picking and configuring a catalog item. */
export function CatalogDialog({
  children,
  description,
  onOpenChange,
  open,
  title,
}: {
  children: ReactNode
  description?: string
  onOpenChange: (open: boolean) => void
  open: boolean
  title: string
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="h-[calc(100dvh-2rem)] grid-rows-[minmax(0,1fr)] gap-0 overflow-hidden p-0 has-[[data-configuring]]:h-auto sm:max-w-[calc(100%-2rem)] md:max-h-[min(40rem,calc(100dvh-2rem))] xl:max-w-5xl"
        // Without a description, the title says all there is.
        {...(description === undefined && { "aria-describedby": undefined })}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {description === undefined ? null : (
          <DialogDescription className="sr-only">
            {description}
          </DialogDescription>
        )}
        {children}
      </DialogContent>
    </Dialog>
  )
}

export function CatalogLayout({
  children,
  className,
}: {
  children: ReactNode
  className?: string | undefined
}) {
  return (
    <div
      className={cn(
        "grid min-h-0 flex-1 overflow-hidden rounded-xl border border-border/70 bg-background/35 max-md:grid-rows-[max-content_minmax(32rem,auto)] max-md:overflow-y-auto md:grid-cols-[9.5rem_minmax(0,1fr)_18.5rem] lg:grid-cols-[10.5rem_minmax(0,1fr)_20rem]",
        className
      )}
    >
      {children}
    </div>
  )
}

export function CatalogActions({ children }: { children: ReactNode }) {
  return (
    <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border/60 bg-background/35 p-3 md:p-4">
      {children}
    </footer>
  )
}

export function CatalogNavigation<K extends string>({
  label,
  ariaLabel,
  inline = false,
  items,
  kind,
  disabled,
  onChange,
}: {
  label: string
  ariaLabel: string
  inline?: boolean
  items: ReadonlyArray<{
    id: K
    name: string
    icon: ComponentType<{ className?: string }>
  }>
  kind: K
  disabled: boolean
  onChange: (kind: K) => void
}) {
  return (
    <>
      <p
        className={
          inline
            ? "sr-only"
            : "type-technical-label px-3 pt-3 pb-2 text-muted-foreground"
        }
      >
        {label}
      </p>
      <nav
        aria-label={ariaLabel}
        className={
          inline
            ? "flex w-fit gap-1 rounded-lg border bg-background/50 p-0.5"
            : "flex gap-1 overflow-x-auto border-b border-border/60 px-2 pb-2 md:flex-col"
        }
      >
        {items.map(({ id: item, name, icon: Icon }) => {
          const active = item === kind
          return (
            <button
              key={item}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => {
                if (!active) onChange(item)
              }}
              className={cn(
                "flex shrink-0 items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors duration-150",
                active
                  ? "bg-primary/12 font-medium text-foreground"
                  : "text-muted-foreground hover:bg-accent/55 hover:text-foreground",
                disabled && "pointer-events-none opacity-50"
              )}
            >
              <Icon className="size-3.5 shrink-0" />
              {name}
            </button>
          )
        })}
      </nav>
    </>
  )
}

export function CatalogChoice({
  icon,
  title,
  detail,
  selected,
  disabled,
  onClick,
  children,
}: {
  icon: ReactNode
  title: string
  detail?: string
  selected: boolean
  disabled: boolean
  onClick?: () => void
  children?: ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-3 rounded-lg px-2.5 py-2.5 text-left transition-colors duration-150",
        selected
          ? "bg-primary/14 ring-1 ring-primary/35"
          : "hover:bg-accent/55",
        disabled && "pointer-events-none opacity-50",
        !detail && "py-1.5"
      )}
    >
      <span className="grid size-[40px] shrink-0 place-items-center rounded-lg border border-border/70 bg-background/70 text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold tracking-tight">
          {title}
        </span>
        {detail && (
          <span className="type-support mt-0.5 block truncate text-muted-foreground">
            {detail}
          </span>
        )}
      </span>
      {children}
    </button>
  )
}

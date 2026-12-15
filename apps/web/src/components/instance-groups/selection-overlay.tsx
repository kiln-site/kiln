import * as React from "react"
import { X } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

// What can be done to the rows checked in a table, floating over its foot
// as the backups table's does, so checking a row moves nothing. Escape
// clears the selection, unless a menu, picker or dialog is open over it.

const blockingOverlaySelector = [
  '[data-slot="combobox-content"][data-open]',
  '[data-slot="dialog-content"][data-open]',
  '[data-slot="dialog-content"][data-state="open"]',
  '[data-slot="dropdown-menu-content"][data-state="open"]',
  '[data-slot="popover-content"][data-state="open"]',
  '[data-slot="drawer-content"][data-state="open"]',
].join(",")

export function SelectionOverlay({
  children,
  count,
  disabled = false,
  onClear,
  placement = "table",
}: {
  /** The actions, after the count and its clear button. */
  children: React.ReactNode
  count: number
  disabled?: boolean
  onClear: () => void
  /**
   * `table` floats over the foot of the nearest positioned scroll box;
   * `page` keeps to the foot of the page's own scroll, taking no room.
   */
  placement?: "page" | "table"
}) {
  React.useEffect(() => {
    if (count === 0) return
    const clearOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (document.querySelector(blockingOverlaySelector)) return
      onClear()
    }
    window.addEventListener("keydown", clearOnEscape)
    return () => window.removeEventListener("keydown", clearOnEscape)
  }, [count, onClear])

  if (count === 0) return null

  const bar = (
    <div className="pointer-events-auto flex max-w-full animate-in flex-wrap items-center gap-1.5 rounded-xl border border-accent-border/30 bg-[color-mix(in_oklab,var(--surface-overlay)_88%,transparent)] p-1.5 pl-3 text-popover-foreground shadow-2xl shadow-black/45 backdrop-blur-xl fade-in-0 slide-in-from-bottom-2">
      <span
        aria-live="polite"
        className="mr-1 inline-flex items-center gap-2 text-sm font-semibold whitespace-nowrap"
      >
        <span className="rounded-sm border border-border bg-muted/50 px-1.5 py-0.5 text-xs tabular-nums">
          {count}
        </span>
        <span>Selected</span>
      </span>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label="Clear selection"
            disabled={disabled}
            size="icon-xs"
            type="button"
            variant="ghost"
            onClick={onClear}
          >
            <X />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">Clear selection</TooltipContent>
      </Tooltip>
      <span aria-hidden className="mx-0.5 h-5 w-px bg-border" />
      {children}
    </div>
  )

  return (
    <div
      className={cn(
        "pointer-events-none z-30",
        placement === "table"
          ? "absolute inset-x-0 bottom-3 flex justify-center px-3"
          : "sticky bottom-3 h-0"
      )}
    >
      {placement === "table" ? (
        bar
      ) : (
        <div className="absolute inset-x-0 bottom-0 flex justify-center px-3">
          {bar}
        </div>
      )}
    </div>
  )
}

import * as React from "react"
import { Search } from "lucide-react"

import { cn } from "@workspace/ui/lib/utils"

import { OnDemand } from "~/components/on-demand"
import { withStyles } from "~/lib/styles-ready"

import { preloadSearchIndex } from "./search-index"

const loadDialog = () => withStyles(() => import("./search-dialog"))
const SearchDialog = React.lazy(loadDialog)

const SearchContext = React.createContext<(() => void) | null>(null)

// Opens search from anywhere: ⌘K, Ctrl+K, or "/" outside a text field.
export function SearchProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false)
  const show = React.useCallback(() => setOpen(true), [])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() === "k" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey
      ) {
        event.preventDefault()
        setOpen((current) => !current)
        return
      }
      if (event.key === "/" && !isEditable(event.target)) {
        event.preventDefault()
        setOpen(true)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    // Ready before anyone presses ⌘K, but after the page itself. Safari has
    // no idle callback.
    const timer = window.setTimeout(() => void loadDialog(), 3_000)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.clearTimeout(timer)
    }
  }, [])

  return (
    <SearchContext.Provider value={show}>
      {children}
      <OnDemand open={open}>
        <SearchDialog open={open} onOpenChange={setOpen} />
      </OnDemand>
    </SearchContext.Provider>
  )
}

export function useOpenSearch(): () => void {
  const open = React.useContext(SearchContext)
  if (!open) throw new Error("useOpenSearch needs a SearchProvider")
  return open
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT")
  )
}

// The header's search field. It's a button that opens the dialog.
export function SearchButton({ className }: { className?: string }) {
  const open = useOpenSearch()
  const shortcut = React.useSyncExternalStore(
    noopSubscribe,
    () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"),
    () => "⌘"
  )
  return (
    <button
      type="button"
      onClick={open}
      onPointerEnter={() => void preloadSearchIndex()}
      onFocus={() => void preloadSearchIndex()}
      className={cn(
        "flex h-9 items-center gap-2.5 border border-border bg-card/60 px-3 text-sm text-muted-foreground transition-colors outline-none hover:border-foreground/20 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
        className
      )}
    >
      <Search className="size-4 shrink-0" />
      <span className="flex-1 text-left">Search the docs</span>
      <kbd className="hidden h-5 items-center gap-0.5 border border-border bg-muted/40 px-1.5 font-mono text-[0.6875rem] text-foreground sm:inline-flex">
        {shortcut} K
      </kbd>
    </button>
  )
}

function noopSubscribe() {
  return () => {}
}

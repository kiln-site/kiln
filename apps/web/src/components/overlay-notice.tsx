import * as React from "react"
import { LoaderCircle, X } from "lucide-react"

import { useElapsed } from "@/components/use-elapsed"

// Consoles and terminals reconnect after about 0.5 s, then 1.5 s, then 3.5 s.
// Waiting past the second try means a notice that shows also stays a while.
const LOADING_DELAY_MS = 2_000

/**
 * A short notice floating over the top of a live view (console output, a
 * terminal), so it never shifts the content below it. A warning says the view
 * isn't working right now, so it stays until that ends. Info can be closed,
 * which hides it for as long as it stays mounted: give each kind of notice its
 * own `key`, and use `onDismiss` to remember it longer. `delayMs` holds back
 * one that what comes next may replace right away, so it doesn't flash.
 */
export function OverlayNotice({
  icon,
  loading = false,
  delayMs = loading ? LOADING_DELAY_MS : 0,
  message,
  onDismiss,
  tone = "warning",
}: {
  icon?: React.ReactNode
  loading?: boolean
  delayMs?: number
  message: string
  onDismiss?: () => void
  tone?: "info" | "warning"
}) {
  const [dismissed, setDismissed] = React.useState(false)
  const due = useElapsed(delayMs)
  if (dismissed || !due) return null
  return (
    <div className="pointer-events-none absolute top-3 left-1/2 z-20 max-w-[calc(100%-2rem)] -translate-x-1/2">
      <div
        role="status"
        className={`type-meta flex items-center gap-1.5 border bg-stone-950/90 px-2.5 py-1.5 shadow-lg shadow-black/35 backdrop-blur-sm ${
          tone === "warning"
            ? "border-amber-400/20 text-amber-200"
            : "border-sky-400/20 text-sky-200"
        }`}
      >
        {loading ? (
          <LoaderCircle className="size-3 shrink-0 animate-spin" />
        ) : (
          icon
        )}
        <span className="min-w-0 truncate">{message}</span>
        {tone === "info" ? (
          <button
            type="button"
            aria-label="Dismiss"
            className="pointer-events-auto relative -mr-1 ml-0.5 shrink-0 text-current/60 after:absolute after:-inset-2 hover:text-current"
            // Keeps the keyboard in the terminal under it.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setDismissed(true)
              onDismiss?.()
            }}
          >
            <X className="size-3" />
          </button>
        ) : null}
      </div>
    </div>
  )
}

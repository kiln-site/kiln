import * as React from "react"
import { Check, Copy } from "lucide-react"

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

export function CopyButton({
  text,
  label,
  onCopy,
}: {
  text: string
  label: string
  onCopy?: () => void
}) {
  const [copied, setCopied] = React.useState(false)
  React.useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1_800)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={copied ? "Copied" : label}
            className={cn(
              "grid size-8 shrink-0 place-items-center border border-border bg-background/60 transition-colors",
              copied
                ? "text-emerald-400"
                : "text-muted-foreground hover:text-foreground"
            )}
            onClick={() => {
              void navigator.clipboard?.writeText(text).then(() => {
                setCopied(true)
                onCopy?.()
              })
            }}
          >
            {copied ? (
              <Check className="size-3.5" />
            ) : (
              <Copy className="size-3.5" />
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6}>
          {copied ? "Copied" : label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

import { Lock } from "lucide-react"

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

/**
 * Marks a setting something else holds, such as the Kiln file an App
 * follows: it is changed there, so it isn't offered to change here.
 */
export function HeldMark({
  by,
  className,
}: {
  /** What holds it, as it's named: `kiln.yaml`, or a Brick's name. */
  by: string
  className?: string
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={heldBy(by)}
          className={cn(
            "inline-flex shrink-0 rounded-sm text-muted-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring",
            className
          )}
          role="img"
          tabIndex={0}
        >
          <Lock className="size-3" aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{heldBy(by)}</TooltipContent>
    </Tooltip>
  )
}

/** Why something held can't be changed here, as its mark says it. */
export const heldBy = (by: string) => `Set by ${by}`

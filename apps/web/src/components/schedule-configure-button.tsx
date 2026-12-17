import { SlidersHorizontal, TriangleAlert } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

export function ScheduleConfigureButton({
  label,
  summary,
  warning,
  onClick,
}: {
  label: string
  summary: string
  warning?: boolean
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-haspopup="dialog"
          aria-label={label}
          className="h-8 max-w-full min-w-0 shrink justify-start"
          size="sm"
          type="button"
          variant="outline"
          onClick={onClick}
        >
          {warning ? (
            <TriangleAlert className="size-3.5 text-amber-400 light:text-amber-700" />
          ) : (
            <SlidersHorizontal className="size-3.5" />
          )}
          <span className="truncate">{summary}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent className="grid gap-0.5 break-words" side="top">
        <span>{label}</span>
        <span className="font-normal">{summary}</span>
      </TooltipContent>
    </Tooltip>
  )
}

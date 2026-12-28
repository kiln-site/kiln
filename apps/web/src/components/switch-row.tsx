import * as React from "react"
import { Info } from "lucide-react"

import { Switch } from "@workspace/ui/components/switch"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

/** A setting that is on or off, explained by the icon beside its name. */
export function SwitchRow({
  checked,
  disabled,
  info,
  label,
  onCheckedChange,
}: {
  checked: boolean
  disabled?: boolean
  info?: string
  label: string
  onCheckedChange: (checked: boolean) => void
}) {
  const switchId = React.useId()
  return (
    // Named, or the label would belong to the info button, which comes first.
    <label
      htmlFor={switchId}
      className="flex items-center justify-between gap-3 rounded-lg border p-3"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 text-xs font-medium">{label}</span>
        {info ? <SwitchInfo info={info} label={label} /> : null}
      </span>
      <Switch
        id={switchId}
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </label>
  )
}

function SwitchInfo({ info, label }: { info: string; label: string }) {
  const [open, setOpen] = React.useState(false)
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`About ${label.toLowerCase()}`}
          className="shrink-0 text-muted-foreground hover:text-foreground"
          // A touchscreen has no hover, so a tap opens it too.
          onClick={(event) => {
            event.preventDefault()
            setOpen(true)
          }}
        >
          <Info className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-72 wrap-anywhere">
        {info}
      </TooltipContent>
    </Tooltip>
  )
}

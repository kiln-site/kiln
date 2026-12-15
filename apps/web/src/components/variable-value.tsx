import * as React from "react"
import { useMutation } from "@tanstack/react-query"
import { Copy, Eye, EyeOff, LoaderCircle } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@workspace/ui/components/tooltip"
import { fail } from "@/components/value-source"
import { getValueForPaste } from "@/server/shared-values"

export function VariableValue({
  label,
  reference,
  metadata,
  hideLabel,
  mobileScope,
  disabled,
  children,
}: {
  hideLabel?: boolean
  mobileScope?: string
  label: string
  reference: Parameters<typeof getValueForPaste>[0]["data"]
  metadata?: string | undefined
  disabled?: boolean
  children?: (hide: () => void) => React.ReactNode
}) {
  const [value, setValue] = React.useState<string>()
  const read = useMutation({
    mutationFn: async (action: "copy" | "reveal") => {
      const text = await getValueForPaste({ data: reference })
      if (action === "copy") {
        await navigator.clipboard.writeText(text)
        showToast({ type: "success", message: "Value copied" })
      } else setValue(text)
    },
    onError: fail,
  })
  const shown = value !== undefined
  const reveal = (shown ? "Hide " : "Reveal ") + label
  return (
    <>
      <div className="min-w-0 flex-1">
        {hideLabel ? null : (
          <div className="type-control-sm truncate">{label}</div>
        )}
        {mobileScope ? (
          <div className="type-meta truncate text-muted-foreground sm:hidden">
            {mobileScope}
          </div>
        ) : null}
        <div className="type-meta max-h-5 overflow-x-auto font-mono whitespace-pre text-muted-foreground">
          {metadata ?? value ?? "••••••••••••"}
        </div>
      </div>
      {metadata === undefined ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="active:not-aria-[haspopup]:translate-y-0"
              aria-label={reveal}
              aria-pressed={shown}
              disabled={disabled || read.isPending}
              onClick={() =>
                shown ? setValue(undefined) : read.mutate("reveal")
              }
            >
              {read.isPending && read.variables === "reveal" ? (
                <LoaderCircle className="animate-spin" />
              ) : shown ? (
                <EyeOff />
              ) : (
                <Eye />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent sideOffset={6} className="z-[90]">
            {shown ? "Hide value" : "Reveal value"}
          </TooltipContent>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="active:not-aria-[haspopup]:translate-y-0"
            aria-label={"Copy value of " + label}
            disabled={disabled || read.isPending}
            onClick={() => read.mutate("copy")}
          >
            <Copy />
          </Button>
        </TooltipTrigger>
        <TooltipContent sideOffset={6} className="z-[90]">
          Copy value
        </TooltipContent>
      </Tooltip>
      {children?.(() => setValue(undefined))}
    </>
  )
}

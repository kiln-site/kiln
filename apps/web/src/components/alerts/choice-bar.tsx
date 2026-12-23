import * as React from "react"

import { cn } from "@workspace/ui/lib/utils"

/** One of a few, all of them in sight. */
export function ChoiceBar<Value extends string | null>({
  choices,
  disabled,
  label,
  value,
  onChange,
}: {
  choices: ReadonlyArray<{ readonly label: string; readonly value: Value }>
  disabled: boolean
  label: string
  value: Value
  onChange: (value: Value) => void
}) {
  const name = React.useId()
  return (
    <div
      aria-label={label}
      className="grid auto-cols-fr grid-flow-col border bg-background/45 p-0.5"
      role="radiogroup"
    >
      {choices.map((choice) => (
        <label
          key={choice.label}
          className={cn(
            "flex h-8 cursor-pointer items-center justify-center text-xs font-medium text-muted-foreground transition-colors hover:text-foreground has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring",
            choice.value === value && "bg-accent text-foreground",
            disabled && "pointer-events-none opacity-50"
          )}
        >
          <input
            checked={choice.value === value}
            className="sr-only"
            disabled={disabled}
            name={name}
            type="radio"
            onChange={() => onChange(choice.value)}
          />
          {choice.label}
        </label>
      ))}
    </div>
  )
}

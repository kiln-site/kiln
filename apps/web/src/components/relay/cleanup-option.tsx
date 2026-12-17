import * as React from "react"

export function CleanUpOption({
  checked,
  children,
  disabled,
  icon,
  onChange,
  title,
}: {
  checked: boolean
  children: React.ReactNode
  disabled?: boolean
  icon: React.ReactNode
  onChange: (checked: boolean) => void
  title: string
}) {
  const id = React.useId()
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border/70 bg-background/35 p-3 transition-colors hover:bg-muted/25 has-checked:border-primary/35 has-checked:bg-primary/[0.06]">
      <input
        aria-describedby={id}
        checked={checked}
        className="mt-0.5 size-4 shrink-0 rounded-[3px] border-input accent-primary"
        disabled={disabled}
        type="checkbox"
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="mt-0.5 shrink-0 text-muted-foreground [&>svg]:size-4">
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold">{title}</span>
        <span
          id={id}
          className="mt-0.5 block text-xs leading-5 text-muted-foreground"
        >
          {children}
        </span>
      </span>
    </label>
  )
}
